# PagerDuty Sync -- ServiceNow-native on-call sync

Reads on-call configuration from ServiceNow's On-Call Scheduling tables (`cmn_rota`, `cmn_rota_roster`,
`cmn_rota_member`, `cmn_schedule_span`, `roster_schedule_span`) for the groups you enroll, and writes it to
PagerDuty as **schedules and escalation policies**, using PagerDuty's v3 "shift-based schedules" API
(`schedules` -> `rotations` -> `events`, RFC 5545 recurrence). Edits in ServiceNow are collected, debounced, and
pushed automatically; a manual sync button is available on the rota and group forms.

All outbound HTTP goes through the PagerDuty integration app's `x_pd_integration.PagerDuty_REST` Script Include, so this
runs only on an instance that already has that app installed and configured.

**Contents:** [How it works](#how-it-works) · [Requirements](#requirements) · [Installation](#installation) ·
[Day-to-day use](#day-to-day-use) · [Troubleshooting](#troubleshooting) · [Maintenance](#maintenance) ·
[Developing and releasing](#developing-and-releasing) · [Reference](#reference)

## How it works

### The pieces and how they relate

```mermaid
flowchart TB
  subgraph SN["ServiceNow instance (Global scope)"]
    SRC["On-call tables<br/>cmn_rota / roster / member<br/>cmn_schedule_span<br/>roster_schedule_span"]
    BR["5 Business Rules<br/>'PagerDuty Sync Pending - *'<br/>mark the group pending"]
    ENR[("u_pagerduty_sync_group<br/>enrollment + sync state")]
    JOB["Scheduled Job<br/>Process Pending (every hour)<br/>Nightly Catch-All"]
    UIA["UI Actions<br/>Sync All / Sync This"]
    EVT["Event pagerduty_sync.requested<br/>+ Script Action"]
    SI["Script Include<br/>PagerDutySync"]
    APP["PagerDuty app<br/>x_pd_integration.PagerDuty_REST"]
  end
  PD["PagerDuty<br/>schedules (v3) +<br/>escalation policies"]

  SRC -- "insert / update / delete" --> BR
  BR -- "markPendingForRecord()" --> ENR
  JOB -- "processPending() / markAllPending()" --> SI
  UIA -- "gs.eventQueue" --> EVT
  EVT -- "syncGroupTracked() / syncAllTracked()" --> SI
  SI <-->|"lock, history,<br/>enrolled groups"| ENR
  SI -- "reads config" --> SRC
  SI -- "REST" --> APP
  APP -- "HTTPS" --> PD
```

Only groups with a row in `u_pagerduty_sync_group` are ever touched. The Business Rules never call PagerDuty; they only
stamp the group as pending. Syncing happens in the scheduled job or from a manual button.

### Data the sync reads

```mermaid
erDiagram
  sys_user_group ||--o{ cmn_rota : "has rotas (regions / shifts)"
  sys_user_group ||--o| u_pagerduty_sync_group : "enrolled by"
  cmn_rota ||--o{ cmn_rota_roster : "has rosters (escalation levels)"
  cmn_rota ||--o{ cmn_schedule_span : "coverage window (via schedule)"
  cmn_rota_roster ||--o{ cmn_rota_member : "has members, in order"
  sys_user ||--o{ cmn_rota_member : "is"
  cmn_rota_roster ||--o{ roster_schedule_span : "Provide coverage (override)"
  sys_user ||--o{ roster_schedule_span : "covers"
  u_pagerduty_sync_group {
    reference u_group "mandatory, one row per group"
    datetime u_pending_since
    datetime u_last_change
    datetime u_running_since "lock"
    datetime u_retry_after "backoff"
    string u_last_result "success / failed / skipped"
    string u_last_message
    integer u_consecutive_failures
  }
```

Each **rota** becomes the coverage window (a region or shift); each **roster** is an escalation level (in a follow-the-sun
group, level N holds every rota's Nth roster by order: see [Follow-the-sun levels](#follow-the-sun-levels)); **members** become the
rotation; one-off `roster_schedule_span` (type `on_call`) rows become PagerDuty overrides. See [Reference](#reference) for how
shapes are classified (`single_region`, `follow_the_sun`, `needs_review`) and the exact mapping.

### From an edit to PagerDuty (debounced)

```mermaid
sequenceDiagram
  autonumber
  actor Ed as On-call admin
  participant Src as On-call tables
  participant BR as Business Rules
  participant Row as u_pagerduty_sync_group row
  participant Job as Process Pending (1 hour)
  participant Sync as PagerDutySync
  participant PD as PagerDuty
  Ed->>Src: edit a rota, roster, member, span or coverage
  Src->>BR: before insert / update / delete
  BR->>Row: set u_last_change (u_pending_since if empty)
  loop every hour
    Job->>Row: is any group due?
    Note over Job,Row: due = quiet for 120 s, or 600 s since first change,<br/>not locked, not backing off
  end
  Job->>Row: take lock (u_running_since + u_claim_token)
  Job->>Sync: syncGroup(name, live)
  Sync->>Src: load rotas, rosters, members, spans, coverage
  Sync->>PD: upsert schedules, policy, overrides
  alt success
    Sync-->>Row: u_last_result=success, clear pending, failures=0
  else failure
    Sync-->>Row: u_last_result=failed, retry after 5 / 15 / 60 min
  end
```

### Sync status of one group

```mermaid
stateDiagram-v2
  [*] --> Idle
  Idle --> Pending: an edit, the nightly job, or a manual request
  Pending --> Pending: more edits (timer restarts, capped at 10 min)
  Pending --> Running: due and not locked, lock taken
  Running --> Idle: success (nothing changed during the run)
  Running --> Pending: success but edits arrived during the run
  Running --> Backoff: failed (5, then 15, then 60 minutes)
  Backoff --> Running: retry time reached, or a manual sync
```

## Requirements

| | |
|---|---|
| ServiceNow | A release with On-Call Scheduling (`cmn_rota*`, `OCRotationV2`), and an admin to import the update set. Everything is installed in **Global** scope. |
| PagerDuty integration app | The PagerDuty app (`x_pd_integration`) installed and **configured** (valid API token): this port calls `x_pd_integration.PagerDuty_REST`. |
| Fallback user | The app's property `x_pd_integration.default_user` set to a PagerDuty user id. Members who can't be matched fall back to it; if it is blank, PagerDuty rejects those events and the log warns. |
| PagerDuty users | Each on-call person needs a PagerDuty user with the **same email** (case-insensitive) as their ServiceNow user. Unmatched people are replaced by the fallback user; unmatched people on a coverage override are skipped with a warning. |
| PagerDuty account | One that supports v3 shift-based schedules. |
| Roles | The PagerDuty app's role `x_pd_integration.admin`. The **Sync This** and **Sync All** buttons are visible only to users with it (and to `admin`, which passes every role check). To use a different role, edit the Condition on those UI Actions. |

## Installation

Install from a **built update set** (published in this repo under [`update_set/`](update_set/) and on the GitHub Releases page):
`PagerDuty Sync v<version>.xml`. You don't need Node or the repo to install.

1. **Check the prerequisites** above, in particular that the PagerDuty app works (for example, its own provisioning
   screens reach PagerDuty).
2. **Download** the XML for the version you want.
3. **Import it:** System Update Sets > Retrieved Update Sets > *Import Update Set from XML* > choose the file > Upload.
4. **Preview it:** open the retrieved update set > *Preview Update Set*. It should preview with no errors; if it lists problems on a record,
   use *Compare with local* to see what differs before you accept anything.
5. **Commit it:** *Commit Update Set*.
6. **Check what landed** (all Global scope):

   | What | Where | Expect |
   |---|---|---|
   | Table `u_pagerduty_sync_group` ("PagerDuty Sync Group"), 11 columns | System Definition > Tables | role `u_pagerduty_sync_group_user` can read/write |
   | Script Include `PagerDutySync` | System Definition > Script Includes | Accessible from: **All application scopes**; not client callable |
   | Event `pagerduty_sync.requested` + Script Action "PagerDuty Sync - Script Action" | System Policy > Events | active |
   | UI Actions: Sync All (list banner on `sys_user_group`) and Sync This (form button on `cmn_rota` and `sys_user_group`) | System Definition > UI Actions | active; Condition requires role `x_pd_integration.admin` (Sync This also requires the group to be enrolled) |
   | UI Action: Export On-Call Config (`sys_user_group`) | System Definition > UI Actions | **Inactive** (a diagnostic; Condition also requires `x_pd_integration.admin` if you turn it on) |
   | System Property `x_pd_integration.sync_escalation_delay_override` | System Properties > All Properties | integer, **blank** (see [Escalation delay override](#escalation-delay-override)) |
   | System Property `x_pd_integration.sync_num_loops` | System Properties > All Properties | integer, **blank** (see [Escalation policy repeats](#escalation-policy-repeats)) |
   | 6 Business Rules: five "PagerDuty Sync Pending - *" and "PagerDuty Sync Group - Unique Group" | System Definition > Business Rules | active |
   | Scheduled Jobs: "PagerDuty Sync - Process Pending" and "PagerDuty Sync - Nightly Catch-All" | System Definition > Scheduled Jobs | Process Pending **Inactive** (every hour), Nightly Active (daily at 02:00) |
   | Application menu "PagerDuty Sync" > "PagerDuty Sync Groups" | left navigator | opens the enrollment list |
   | Module "PagerDuty Sync" > "PagerDuty Sync Log" | left navigator (role `admin`) | opens System Logs filtered to the sync's lines, newest first |

   If the Scheduled Jobs are missing, run `fix_script_create_sync_queue_rules_and_jobs.js` (see [Fix scripts](#fix-scripts)).
7. **Enroll one pilot group** (see [Enrolling groups](#enrolling-groups)).
8. **Dry run.** In System Definition > Scripts - Background (Global scope):
   ```javascript
   var sync = new PagerDutySync();
   var result = sync.syncGroup('<exact group name>', true); // true = dry run, never touches PagerDuty
   gs.info(JSON.stringify(result, null, 2));
   ```
   Check the log lines and the JSON: which schedules and escalation policies it would create or update, and the shape it
   classified the group as. When a dry run looks right for every enrolled group, `sync.syncAll(true)` does them all.
9. **Live sync.** Open the group or one of its rotas and click **Sync This Group's PagerDuty On-Call**. A minute or two later the
   group's enrollment row shows *Last sync result* / *message*, and the schedules and policy (named
   `[ServiceNow Sync v3] ...`) are in PagerDuty. Compare who is on call in both systems.
10. **Optional: set the escalation delay override** (see [Escalation delay override](#escalation-delay-override)). It takes effect on
    the next sync of each group.
11. **Turn on automatic syncing.** Activate the scheduled job **PagerDuty Sync - Process Pending**. It runs every hour, so edits reach
    PagerDuty at the first run after they have stopped (or immediately with **Sync This**/**Sync All**). (Until it is active, edits
    are only recorded as pending.)

Optionally wire a notification to `u_consecutive_failures >= 3` on `u_pagerduty_sync_group`; nothing else alerts on failure.

## Day-to-day use

### Enrolling groups

Open **PagerDuty Sync > PagerDuty Sync Groups > New** and pick a group (one row per group; a second row for the same group is rejected).
Enrollment means PagerDutySync **owns** that group's PagerDuty schedules and escalation policies and overwrites them on every
sync; a group that isn't enrolled is never touched. To stop managing a group, delete its row: nothing else is removed, and
its objects stay in PagerDuty (find them by the `[ServiceNow Sync v3]` prefix and delete them there if you want them gone).

### What triggers a sync

| Trigger | Effect |
|---|---|
| Edit to a rota, roster, member, schedule span or "Provide coverage" span of an enrolled group | Group marked pending; synced by the next hourly run once edits have been quiet for 2 minutes (or 10 minutes after the first edit) |
| Nightly Catch-All job (02:00 by default) | Marks every enrolled group pending, to pick up changes no edit announces (a member's from/to date arriving, a `repeat_until` expiring) |
| **Sync This** / **Sync All** buttons (role `x_pd_integration.admin`) | Live sync now, bypassing the hourly job, the quiet period and any failure backoff; shares the same lock and history. If that group is already syncing, the request is queued to run again afterwards |
| `new PagerDutySync().syncGroup(name, true)` in Scripts - Background | Dry run: shows what would happen, changes nothing |

### Escalation delay override

By default the delay between escalation levels comes from each ServiceNow roster's *Time before escalation*, and from the rota's
*Catch-all wait time* for the catch-all step (30 minutes when that is blank). The system property
**`x_pd_integration.sync_escalation_delay_override`** replaces all of them at once:

| Property value | Effect |
|---|---|
| blank (shipped default) | Each escalation rule uses the delay configured in ServiceNow |
| a whole number of minutes, 1 or more (for example `5`) | Every escalation rule the sync builds, **including catch-all rules**, uses that many minutes, in every enrolled group |
| anything else (`0`, negative, decimal, text) | Ignored: one warning is logged (`x_pd_integration.sync_escalation_delay_override is "..."`) and the rota delays are used |

- It applies when a group is next synced. Groups already in PagerDuty keep their old delays until then; click **Sync All** to
  update every group now. Clearing the property and syncing again restores the rota delays.
- It is read once per sync run, so changing it mid-run has no effect on that run.
- Read and write access is `admin` and `x_pd_integration.admin`.
- Re-committing a v24.x update set resets the property to blank (the package carries it with an empty value). Re-apply your value after
  an upgrade.
- Changing the property does not queue a sync by itself (no Business Rule watches `sys_properties`). If a group's policy in
  PagerDuty still shows the old delays, it hasn't synced since: check its enrollment row, then use **Sync This** or **Sync All**.

### Escalation policy repeats

Every synced escalation policy repeats **2** times after its last level by default (PagerDuty's *num_loops*). The system property
**`x_pd_integration.sync_num_loops`** changes that for every enrolled group:

| Property value | Effect |
|---|---|
| blank (shipped default) | 2 repeats |
| a whole number from `0` to `9` | That many repeats (`0` = the policy runs through its levels once and stops) |
| anything else (`10`, negative, decimal, text) | Ignored: one warning is logged (`x_pd_integration.sync_num_loops is "..."`) and 2 is used |

Like the delay override, it is read once per sync run, takes effect on each group's next sync (it doesn't queue one), has read and
write roles `admin` and `x_pd_integration.admin`, and is reset to blank when a v24.x update set is re-committed.

### Reading the result

Each enrollment row records the outcome of its last sync:

| Column | Meaning |
|---|---|
| Last sync result | `success`; `failed` (see message; retried automatically); `skipped` (not enrolled, or no rota with current coverage) |
| Last sync message | One-line summary of what was written, or the error text |
| Pending since / Last change | Un-synced changes are waiting (and since when) |
| Running since | A sync is in progress (a lock older than 15 minutes is treated as stale) |
| Retry after / Consecutive failures | Backoff after failures: 5, then 15, then 60 minutes |

Detail is in the log; see [Finding a sync's log lines](#finding-a-syncs-log-lines) below.

### Finding a sync's log lines

Every line the sync writes has the same shape, so one search finds all of it:

- **Source is `PagerDutySync`.** Open **PagerDuty Sync > PagerDuty Sync Log** (or System Logs > System Log > All and filter on
  *Source*). To export, right-click a column header and choose *Export > XML* (or CSV); add a *Created* range to keep it small.
- **Every message starts with `[PDSync <version> <run id> <group>] #<line> `**, for example
  `[PDSync v24.5 3fa91c Global SQLDBA ADMIN] #014 event=classified ...`. The *run id* is the same on every line of one run, so
  filtering *Message starts with* `[PDSync v24.5 3fa91c` pulls out exactly that sync even from an export without the Source column.
  The `#` number keeps the lines in order. A run of the scheduled job covers several groups under one run id; each line names its group.
- **The first line of a run is `event=run_start`**, with the exact version of `PagerDutySync` that ran and the server time. It tells you
  unambiguously which copy of the script executed.
- **Decisions are `event=<name> key=value ...` lines**, so they are easy to search for:

  | `event=` | Means |
  |---|---|
  | `run_start` | A sync began: entry point, version, server time |
  | `classified` | The group's shape (`single_region`, `follow_the_sun`, `needs_review`) and why |
  | `roster_ignored`, `rota_ignored` | A roster (or rota) with no active members was left out |
  | `level_skipped`, `policy_skipped`, `group_skipped` | An escalation level, a policy or the whole group was not built, and why |
  | `fallback_user` | The fallback user stood in for someone. Says why (`member_has_no_email`, `no_pagerduty_user_with_this_email`, `no_active_members`, a catch-all with no email), where (the roster or step), and the email. Once per run per case |
  | `group_complete` | A group's sync finished: mode (`dry_run` or `live`) and how many schedules, policies and overrides |
  | `payload` | The full JSON of what was (or would be) written. One very long line |

- Other lines are plain text after the `#` number (what was created or updated, notes on rotation alignment, warnings).

### Rules of the road

- **Don't edit synced objects in PagerDuty.** Schedules, rotations, events and overrides on a managed schedule are rebuilt on
  every sync, and an override added by hand is removed.
- Each sync **ends** the live events on a schedule and creates replacements (see [Architecture notes](#architecture-notes)), so a
  PagerDuty schedule's history shows one ended event per sync, except where PagerDuty kept an ended event on call and the sync
  had to delete its rotation (`event=ended_event_still_on_call`).
- Time off isn't synced; one-off "Provide coverage" shifts are.
- A roster with **no active members** (none added, all ended, or none started yet) is **ignored**: it doesn't count towards how
  the group is classified, doesn't make an escalation level, and never gets a fallback-user stand-in. The log says
  `event=roster_ignored group=<group> rota=<rota> roster=<roster> order=N reason=no_active_members`. A rota left with no staffed roster is ignored the same
  way. If every roster of a group is empty, the sync is skipped and PagerDuty is left as it was.
- A level that only some regions staff is built from those regions' rosters. In the other regions' hours nobody is on call at that
  level, and PagerDuty moves on to the next one.
- Which members are active depends only on their *From* / *To* dates. A member's *Order* only sets rotation position, and any value
  is valid: rosters that start a new group of members on a later date commonly number them 1001, 1002 ... so they don't clash with the
  earlier ones.

## Troubleshooting

Start with the enrollment row (*Last sync result* / *message*) and then the log: **PagerDuty Sync > PagerDuty Sync Log**, or System
Logs with *Source* is `PagerDutySync` (see [Finding a sync's log lines](#finding-a-syncs-log-lines)). Search for `event=fallback_user`,
`event=classified` and `event=...ignored` / `...skipped` first: they explain most surprises.

| Symptom | Likely cause | What to do |
|---|---|---|
| Job or rule fails: `PagerDutySync undefined, maybe missing global qualifier` | The record was created in a scoped application (for example while the PagerDuty app's scope was selected) | Open the record, set **Application** to *Global* and call `new global.PagerDutySync()...`. The shipped records already do both |
| Edits never reach PagerDuty | "Process Pending" is **Inactive**; or the group isn't enrolled; or it is backing off | Activate the job; check the enrollment row (*Pending since*, *Retry after*) |
| Group stays pending for up to an hour | Normal: the job runs hourly, and the group must also be past the quiet period (2 min) or the max wait (10 min) | Click **Sync This** to go now |
| Log: `<group> is not enrolled in u_pagerduty_sync_group; nothing to do` | Name typed wrong in a script, or no enrollment row | Use the exact group name; add the row |
| Log: `u_pagerduty_sync_group is missing column(s) ...` | The table is incomplete | Run `fix_script_create_sync_group_table.js` with `DRY_RUN = false`; it adds only what's missing |
| *Last sync result* = `failed` | See *Last sync message* and the log (look for `v3 ... failed -- status ...`) | Fix the cause (token, permissions, a rejected payload); it retries after 5/15/60 min, or click **Sync This** |
| `failed` with PagerDuty 401/403 | The PagerDuty app's token is invalid or lacks rights | Fix it in the PagerDuty app's configuration; the sync uses the app's connection |
| `failed` with 429 | Rate limit (a full sync makes about 10 sequential calls per group). The REST wrapper already retries 3 times | Usually clears on its own on the next retry |
| *Running since* is set for a long time | A run died holding the lock | A lock older than 15 minutes is ignored automatically. To clear it now, empty *Running since* and *Claim token* |
| *Last sync result* = `skipped`, message "no rota with current coverage..." | Every rota of the group has expired (`repeat_until` in the past) or was never loaded | Fix the rota's coverage; PagerDuty objects are left untouched meanwhile |
| Log: `x_pd_integration.default_user is not set` | Fallback user missing | Set the property to a PagerDuty user id |
| Someone shows as the fallback user in PagerDuty | No PagerDuty user with that email | Create or fix the PagerDuty user's email (case-insensitive match) |
| A coverage span isn't applied; log warns about it | Covering user has no PagerDuty match; or it is a repeating, group-wide, or time-off span | See [Coverage overrides](#coverage-overrides-provide-coverage) |
| Group classified `needs_review` | A rota looks like an escalation-only tier (a single roster named like "Escalation only ...") next to rotas with more levels, or a rota has no usable coverage window | Still synced best-effort, flagged "NEEDS REVIEW" in the policy description. Align the levels or give each rota a coverage span |
| On-call order in PagerDuty differs from ServiceNow | Rotation alignment fell back to date math | Look for `ground-truth check` in the log; see [Rotation phase alignment](#rotation-phase-alignment) |
| A roster or level you expected is missing from the PagerDuty policy; log: `event=roster_ignored ... reason=no_active_members` | The roster has no member whose From/To dates cover today | Add a member (or fix their From/To dates), or deactivate the roster if it is not used |
| Several people are paged at once at a level that should follow the sun | The group is `needs_review` and the level's rosters each name one person but cover only part of the day | Update to 24.4+: such levels are built as a windowed schedule. Otherwise check why the group is `needs_review` |
| Sync buttons are missing | You don't have role `x_pd_integration.admin`; or (Sync This) the group isn't enrolled | Grant the role (or change the UI Actions' Condition); enroll the group |
| Sync buttons do nothing | Event or Script Action missing/inactive, or event queue latency (seconds) | Check Event Registry `pagerduty_sync.requested` and the Script Action; check System Logs > Events |
| Escalation delays in PagerDuty are all the same, and not what the rotas say | `x_pd_integration.sync_escalation_delay_override` is set | Clear the property and sync again, or leave it if that is intended |
| Log: `x_pd_integration.sync_escalation_delay_override is "..."` | The property holds something other than a whole number of minutes >= 1 | Fix the value; until then the rota delays are used |
| Log: `x_pd_integration.sync_num_loops is "..."` | The property holds something other than a whole number from 0 to 9 | Fix the value; until then policies repeat 2 times |
| Log: `event=ended_event_still_on_call ... rotation=<id>` | PagerDuty kept an event the sync had ended on call (a PagerDuty fault, seen on about 30% of ended events in testing). The sync deleted that rotation so nobody is paged from it | Nothing to do; that rotation's past shifts are gone from the PagerDuty schedule. See [Architecture notes](#architecture-notes) |
| Someone is paged from a PagerDuty schedule at hours ServiceNow no longer gives them, and the schedule shows their event as ended | The same PagerDuty fault, left over from a version before 24.8 | Sync the group (24.8+ finds and deletes such rotations), or delete the rotation in PagerDuty |
| Coverage ("Provide coverage") that is happening right now is missing in PagerDuty after a sync, and the next sync brings it back; log: `could not reconcile coverage overrides ... 4004 ... Override Has Ended` | Fixed in 24.9. Before that, a sync that deleted a rotation cut its in-progress override short, then tried to delete it again, got PagerDuty's 4004, and stopped before re-creating any override on that schedule | Upgrade to 24.9+. On an older version, syncing the group again restores it |
| Log: `event=schedule_name_collision` | Two levels of one follow-the-sun policy would get the same schedule name (same role label); the later one gets ` (level N)` appended | Usually a roster named like another tier (e.g. a second "Primary"); rename it if the label is wrong |
| Saving an enrollment row fails: "already enrolled" | The unique-group rule doing its job | Edit the existing row |
| A manual sync logs `UNTRACKED (no lock, no history)` | The sync-state columns are missing | Same as the "missing column(s)" row |

## Maintenance

### Upgrading

1. Download the new `PagerDuty Sync v<version>.xml` from `update_set/` or the GitHub release.
2. Import, **Preview**, review any collisions (a collision on a record means it was changed locally; use *Compare with local*),
   and **Commit**. Records are matched by their stable ids, so an upgrade updates them in place.
3. Run a dry run for each enrolled group, then a live **Sync This** on a pilot group.
4. Check that the first log line of the next run shows the new `PagerDutySync` version.

Two settings are part of the update set and are reset when it is re-committed, so check them after an upgrade:

- The Process Pending job's *Active* flag goes back to what the package says (**Inactive**), and its interval to every hour.
  Check that it is Active again if it was before.
- The `x_pd_integration.sync_escalation_delay_override` and `x_pd_integration.sync_num_loops` properties go back to blank. Set
  them again if you use them.
- Also re-check the Condition on the Sync UI Actions if you changed it to a different role.

### Routine care

| Task | How |
|---|---|
| Pause all syncing | Deactivate the "Process Pending" job. Business Rules can stay active; they only record pending changes |
| Force a full resync | Click **Sync All**, or `new PagerDutySync().markAllPending()` (picked up by the next hourly run) |
| Watch health | List *PagerDuty Sync Groups* with *Last sync result*, *Last successful sync*, *Consecutive failures*; add a notification on failures >= 3 |
| Clear a stuck lock | Empty *Running since* and *Claim token* on the row |
| Rotate the PagerDuty token | Change it in the PagerDuty app's configuration; this port has no credentials of its own |
| Remove a group | Delete its enrollment row, then delete its `[ServiceNow Sync v3]` objects in PagerDuty |
| Change the escalation delay | Set or clear `x_pd_integration.sync_escalation_delay_override` (see [Escalation delay override](#escalation-delay-override)), then sync |
| Change how many times policies repeat | Set or clear `x_pd_integration.sync_num_loops` (see [Escalation policy repeats](#escalation-policy-repeats)), then sync |
| Change how often edits are synced | Edit the *Repeat interval* of the "Process Pending" job (every hour by default). Changing it needs no code change |
| Tune timings | `QUIET_PERIOD_SECONDS` (120), `MAX_WAIT_SECONDS` (600), `MAX_RUN_SECONDS` (240), `STALE_LOCK_SECONDS` (900), `RETRY_BACKOFF_MINUTES` ([5, 15, 60]) in `PagerDutySync.initialize()`. With an hourly job these only decide whether a group is due when the job runs, so a pending group usually waits for the next hourly run, and a failed one waits for the first run after its backoff |
| Uninstall | Deactivate the two jobs and the six Business Rules; delete enrollment rows; deactivate the Sync UI Actions; delete the `[ServiceNow Sync v3]` schedules and policies in PagerDuty (the sync never deletes them) |

### Things that grow

Each sync adds one ended event per rotation to a PagerDuty schedule (57 consecutive syncs worked in testing; no cap was found).
`u_pagerduty_sync_group` rows are the only data this port stores in ServiceNow.

## Developing and releasing

### Repository layout

| Path | What it is |
|---|---|
| `PagerDutySync.js` | The Script Include. Where nearly all the logic lives (about 3,500 lines) |
| `pagerduty_sync_script_action.js`, `ui_action_*.js`, `business_rules_mark_pending.js`, `scheduled_job_process_pending_syncs.js` | The other scripts, each with a header comment documenting its record settings |
| `fix_script_create_sync_group_table.js`, `fix_script_create_sync_queue_rules_and_jobs.js` | Scripts - Background scripts that create the table, rules and jobs by hand (see [Fix scripts](#fix-scripts)) |
| `src/` | One Update Set record per YAML file (table, columns, ACLs, rules, UI Actions, jobs) plus **generated** copies of the scripts |
| `packager/` | The Update Set builder and its tests (see `packager/PACKAGER.md`) |
| `update_set/` | Built update sets. The ones you publish are committed here |
| `README.md` | This file |

The top-level `.js` files are the **source of truth for every script**. `src/**/*.js` are generated from them; don't edit those.

### How a release is built and shipped

```mermaid
flowchart TB
  A["Edit top-level .js<br/>or src/**/*.yaml"] --> B["npm test<br/>(src in sync, packager checks)"]
  B --> C["npm run package<br/>sync-to-src + build"]
  C --> D["update_set/<br/>PagerDuty Sync v24.7.xml"]
  D --> E["Import on a clean instance<br/>Preview, Commit, dry run, live sync"]
  E --> F["git commit + tag<br/>push to GitHub"]
  F --> G["GitHub release<br/>attach the XML"]
  G --> H["Customer: download,<br/>Retrieved Update Sets,<br/>Preview, Commit"]
```

### Day-to-day development

1. `npm install` (once).
2. Change a script in its top-level file, or a record setting in `src/**/*.yaml`.
3. `npm test` runs the packager tests and checks that `src/` matches the top-level scripts.
4. `npm run package` rebuilds the update set into `update_set/`.
5. Import it on a dev instance (or paste the changed script into the dev record), then test with a **dry run** and a live
   sync of a test group. Background scripts and the enrollment table make this quick: enroll a test group, run
   `new PagerDutySync().syncGroup('<group>', true)`, read the log.
6. Code style: `PagerDutySync.js` is plain ES5 in `Class.create()` prototype style, global scope, no external dependencies other
   than `x_pd_integration.PagerDuty_REST` and ServiceNow's own APIs. Match it. Every behaviour that was confirmed against a real
   instance has its evidence in a comment next to the code; keep that habit.

Adding a record that is easier to set up in the UI (a new ACL, form layout, and so on): build it on the dev instance in an update
set, export that, and pull it into `src/` with `node packager/xml-to-src.js <export.xml> --out=src` (existing files are kept
unless `--force`). If it has a script, add its source mapping in `packager/sync-to-src.js`.

### Releasing

1. Bump `VERSION` in `PagerDutySync.initialize()` (it appears in every run's first log line) and `version` in `src/defaults.yaml`
   (it names the update set: `PagerDuty Sync v<version>`).
2. `npm test && npm run package`.
3. **Test the built XML on a clean instance** with the PagerDuty app installed: import, preview (no problems), commit, check the
   table in the installation checklist, dry run, live sync of a pilot group. Don't ship an update set that hasn't been imported.
4. Commit the new XML in `update_set/` along with the source changes; tag the commit (`v<version>`); push.
5. Create a GitHub release for the tag and **attach the XML**. Release notes: what changed, whether any record or column changed
   (customers who customized it will see a collision at preview), and anything to do after committing (for example, re-activating
   the job).

### Notes for contributors

- The enrollment table and its Business Rule are created by the update set. The fix scripts exist as a repair path and for creating
  records piece by piece, so keep them consistent with `src/` (`packager/sync-to-src.js --check` verifies the rule and job scripts they embed).
- The `rotation_schedule`/`rotation_payload` fields are **not** read for ground truth; `OCRotationV2.getSpans()` is. See
  [Ground-truth on-call lookup](#ground-truth-on-call-lookup).

## Reference

Design notes and the evidence behind them.

### Enrollment

Enrollment is indicated by the presence of a `sys_user_group` in a small table:

| Table | `u_pagerduty_sync_group` ("PagerDuty Sync Group", Global scope) |
|---|---|

| Column | Label | Type | Notes |
|---|---|---|---|
| `u_group` | Group | Reference to `sys_user_group` | **Mandatory**, display column. Kept unique by the Business Rule "PagerDuty Sync Group - Unique Group" (see [Fix scripts](#fix-scripts)), not a unique index -- ServiceNow won't set the Unique flag over a reference column's automatic index. |

One row per group whose PagerDuty on-call config should be sourced from ServiceNow.
Presence in this table means `PagerDutySync` owns that group's schedules/escalation
policies and will overwrite them on every sync; absence means the group is never
touched, no matter what's in `cmn_rota` for it. This is deliberately opt-in, not
auto-discovered from "any group with a rotation," and separate from the core app's
own `x_pd_integration_pagerduty_schedule`/`x_pd_integration_pagerduty_escalation`
auto-provisioning fields on `sys_user_group`, which is a different mechanism this
port doesn't touch or need to know about.

`PagerDutySync.isEnrolled(groupName)` is the one place that knows what "enrolled"
means -- the Business Rules and contextual UI Action condition scripts call it
directly, so there's a single source of truth.

### Debounced sync queue

`u_pagerduty_sync_group` also carries the per-group sync state, so there is no
separate queue table. `fix_script_create_sync_group_table.js` creates these columns
(all Global scope, none mandatory):

| Column | Label | Type | Meaning |
|---|---|---|---|
| `u_pending_since` | Pending since | Date/Time | When the first un-synced change arrived. Empty = nothing waiting. |
| `u_last_change` | Last change | Date/Time | When the most recent change arrived (what the quiet period waits on). |
| `u_running_since` | Running since | Date/Time | Lock. Empty = not syncing; a lock older than `STALE_LOCK_SECONDS` (15 min) is treated as stale. |
| `u_claim_token` | Claim token | String (40) | Confirms which run won the lock. Internal -- hide it from forms. |
| `u_retry_after` | Retry after | Date/Time | Backoff after a failure. Empty = no backoff. |
| `u_last_attempt` | Last sync attempt | Date/Time | When the last sync started. |
| `u_last_result` | Last sync result | String (40) with choice list: `success`, `failed`, `skipped` | Outcome of the last attempt. Audited. |
| `u_last_message` | Last sync message | String (4000) | Error text, or a one-line summary of what was written. Audited. |
| `u_last_success` | Last successful sync | Date/Time | When the last successful sync finished. Audited. |
| `u_consecutive_failures` | Consecutive failures | Integer | Drives the retry backoff. Reset to 0 on success. |

The script turns on **Audit** for `u_last_result`, `u_last_message` and `u_last_success`,
which gives a history of syncs for free. `PagerDutySync` logs an error and does nothing if
any column is missing, rather than silently ignoring writes to it.

How it works:

1. The five Business Rules (see [Fix scripts](#fix-scripts)) call
   `markPendingForRecord(current, previous)`, which sets `u_last_change` (and
   `u_pending_since`, if empty) on the enrolled group's row. Records of groups that
   aren't enrolled are ignored.
2. The hourly job calls `processPending()`. A group is *due* once its last
   change is `QUIET_PERIOD_SECONDS` (120) old, or `MAX_WAIT_SECONDS` (600) have
   passed since the first un-synced change (so continuous edits can't defer a sync
   forever), and it is not locked or backing off. Due groups are synced one at a time,
   oldest first, until `MAX_RUN_SECONDS` (240) is used up.
3. Each sync takes the row's lock, runs a live `syncGroup()` inside a `try/catch`, and
   writes `u_last_*`. If anything changed *during* the sync the group stays pending
   and syncs again; otherwise `u_pending_since` is cleared.
4. A failure leaves the group pending and retries after 5, then 15, then 60 minutes
   (`RETRY_BACKOFF_MINUTES`). A fresh edit does not shorten a backoff; a manual sync does.
5. The UI Actions / Script Action (`syncGroupTracked`, `syncAllTracked`) use the same
   lock and history. If a sync of that group is already running, the request is queued
   (marked pending) instead of run concurrently. Dry runs skip all of this.
6. A nightly job marks every enrolled group pending (`markAllPending`) to pick up
   changes no edit announces: a member's `from`/`to` date arriving, a `repeat_until`
   expiring.

Limits: the lock is claim-then-confirm, not a true atomic compare-and-set (ServiceNow
has none), so two runs claiming the same group within a few milliseconds could both
proceed; syncs are idempotent upserts, so the worst case is a redundant sync. The
queue does not delete a PagerDuty schedule when a roster or rota is deleted, and
there are no notifications on failure beyond `u_consecutive_failures` and the system
log -- wire a notification to `u_consecutive_failures >= 3` if you want one.

### Follow-the-sun levels

In a `follow_the_sun` group each escalation level is one PagerDuty schedule with one event per rota. **Level N holds the Nth
roster of every rota**, counting each rota's staffed rosters in `order`. The raw order *value* doesn't matter across rotas:
ServiceNow only uses `order` to sequence the rosters within a rota, and rotas whose coverage overlaps are on call at the same
time, each starting at its own first roster. Until 24.8 levels were grouped by the order value itself. That broke Major Incident
(Global), where an extra rota "Escalations 1" (08:00-20:00 ET) has a single roster "Primary" with order 700, meant as a second
primary during those hours: it became a fifth level, under the same schedule name as level 1, and overwrote level 1's schedule.
Now it joins level 1, and PagerDuty pages both that rota's person and the region's primary (confirmed: overlapping rotations in
one v3 schedule are both on call at the same level).

- Where every rota's orders line up (100/200/300...), which was every other group exported up to 24.8, the levels are the same
  as before.
- A gap in one rota's orders (Primary 100, Tertiary 300) puts its Tertiary at level 2, which is where ServiceNow escalates next.
- If one level holds rosters with different role names, the log says
  `"<group>" level N groups regions with different role names [...]`.
- If two levels would get the same schedule name, the later one gets ` (level N)` appended and the log says
  `event=schedule_name_collision`.
- `needs_review` groups still group by order value (their schedules are named `<group> - level <order>`).

### Naming convention

Every schedule and escalation policy this port creates or updates gets a
`[ServiceNow Sync v3] ` name prefix and a `description` noting it's managed by this
sync and will be overwritten on the next run. This lets anyone scanning PagerDuty's
UI tell at a glance which objects are ServiceNow-managed (and, since PagerDuty sorts
lists alphabetically, they cluster together), and keeps it distinct from the core
app's own auto-provisioned naming (`SN-<group>` / `SN:<group>`) so the two mechanisms
can't collide if a group is ever under both. Defined once as
`SYNCED_NAME_PREFIX`/`SYNCED_DESCRIPTION` in `PagerDutySync.initialize()`.

A group's escalation policy has **one stable name whatever the group's
classification is**. A `needs_review` group used to get a `... (NEEDS REVIEW)` name
suffix, so any classification change (e.g. a rota losing its coverage window) changed
the policy's identity and a second, duplicate policy was created instead of updating
the first. The flag now lives in the policy's *description* ("NEEDS REVIEW: ...").
Policies created under the old suffixed name are adopted and renamed in place on the
next sync (`_upsertEscalationPolicy` -> `_findByName(..., alternateNames)`); if both
the plain and the suffixed name already exist, the plain one is updated, the other is
left alone, and the log says it looks like a stale duplicate. **Schedules are not yet
covered by this:** follow_the_sun names them by role (`<group> - Primary`), best-effort
by level (`<group> - level 100`), so a classification flip still forks a second set of
schedules -- it just no longer forks the policy or (for expired rotas) happens at all.

### Rotation phase alignment

`cmn_rota_roster.rotation_start_date`/`rotation_start_time` is sent to PagerDuty as
an event's `effective_since`, on the assumption that field controls which member
shows as currently on-call. **It doesn't.** Confirmed against PagerDuty's own v3
API reference for `POST .../events`: `effective_since` is documented as "When this
event starts producing shifts" (a visibility floor) with "past values are clamped
to now" -- and confirmed live, separately, that resyncing an event (which always
gets a fresh `effective_since` stamped to the sync's own run time) does not change
who's actually shown on-call. Phase is governed entirely by `start_time` +
`recurrence`, which this port derives from the coverage window's own span anchor
(`window.anchorUtcIso`) -- a value with no configured relationship to
`rotation_start_date` at all. Nothing forces the two to agree, and in real data
they usually don't (confirmed against a real customer export: two of five regions
in one group landed exactly on a half-cycle boundary -- a permanent, deterministic
member-position swap, not an intermittent glitch).

Fixed by rotating the `assignment_strategy.members` array (in `_buildEvent`, via
`_rotationMemberOffset`/`_rotateForPhase`) by however many shift-blocks separate
the two anchors, so occurrence 0 at `start_time` lines up with whichever member
should really be first as of `rotation_start_date`. A blank `rotation_start_date`
leaves the array unrotated (same "no real anchor to align to" fallback
`_rotationPhaseAnchorIso` already applies to `effective_since`). Deliberately
**not** applied in `_buildAlternatingEvent` (the paired week-on/week-off path) --
that function already anchors purely to the shared coverage window on purpose,
since there's no single side's `rotation_start_date` that would be the "right" one
to pick for a merged pair.

This offset-from-`rotation_start_date` math is now only a *fallback* -- see
"Ground-truth on-call lookup" below for what runs first and why the date-math
estimate alone isn't safe once a roster's membership has ever changed.

Validated two ways before deploying: isolated unit tests against known values
(including the exact case that first surfaced this, and a DST-crossing case that
caught a second bug in an earlier version of the local-date resolution), and an
exhaustive check against a real 8-group/68-roster customer export, using each
member's own `rotation_schedule` (ServiceNow's own system-generated per-member
on-call computation) as independent ground truth: 0 regressions, 15 confirmed real fixes (only 2 of which had been
reported; the rest were latent). The remaining unrotated cases in that export
were all accounted for, not just unverified -- 17 resolved to the
`_buildAlternatingEvent` path (confirmed via matching coverage-window shapes at
the same order value, which is exactly what that function's own pairing detection
looks for) and 1 to an already-diagnosed unrelated data issue (a blank
`cmn_rota_member.member` reference).

**Only the DATE decides whether a roster has a rotation start.** `000000` is a
real time (midnight) -- all-day rotations store exactly that -- so a real
`rotation_start_date` with a `000000` time is used as-is (`_hasRotationStart`,
`_rotationStartTime`). An earlier version treated an all-zero *time* as ServiceNow's
"unset" sentinel too, which silently skipped alignment for every such roster; a
customer's SQLDBA APAC-1 Primary (8 members, real start date, midnight time) came
out exactly one shift-block off because of it -- 14 rosters in that export had the
same shape, and correcting it took the confirmed-fix count from 7 to 15. Only an
all-zero *date* means unset.

#### Ground-truth on-call lookup

The array-rotation approach above (the date-math branches in `_rotationAlignment`)
estimates who's first by recomputing occurrence-count from `rotation_start_date`
using the roster's *current* member count and order values -- implicitly assuming
that count has never changed. **It isn't a safe assumption.** Reported live by a
customer: after adding a member to Major Incident's NA/EMEA Primary rosters and
resyncing, the new member showed up in PagerDuty "in a different order" than
ServiceNow.

Read ServiceNow's actual on-call engine to understand why
(`OnCallRosterSNC.getActiveMembersOrdered`, fired synchronously by a business
rule whenever roster membership changes): on the older engine it does **not**
recompute the whole rotation's history when a member is added or removed. It finds
whoever was on call the day before, then continues the round-robin from there --
the next member is whichever remaining member has the next-higher `order`, wrapping
around. That's a fundamentally different algorithm from "occurrence-count mod
current N," and the two only coincide when the member count has been constant since
`rotation_start_date`. (The 2024 engine behaves differently again: it hands off to
"next by order" immediately at the moment of the edit, truncating whoever was
mid-turn.) Either way, date-math alone can't be trusted.

**The fix**: before falling back to date-math, `_rotationAlignment` asks
ServiceNow directly, via `_groundTruthMemberIndex`, who it has on call. That calls
`OCRotationV2.getSpans()` (the same live computation ServiceNow's own on-call
calendar uses, via `_getSpansForRota`) at `asOf` -- the sync's own run time -- and
keeps the `cmn_rota_member` entries. `OCRotationV2` decides internally which
schedule engine the rota is on, so this code never has to. If nothing is on call at
that exact instant (e.g. regions whose coverage windows leave a daily gap),
`_getSpansForRotaForward` searches the nearest *future* occurrence instead -- forward
only, since a past read risks predating a membership change, while anything ServiceNow
reports about the future is computed fresh. `_offsetForGroundTruth` then back-solves
the array rotation that reproduces that member in the matching PagerDuty slot.
Results are memoized per (rota, instant) per `PagerDutySync` instance.

Two earlier approaches were tried and dropped: reading each member's
`cmn_rota_member.rotation_schedule` through `GlideSchedule` (can silently answer
wrong, and is permanently `null` on 2024-engine rotas), and reading
`cmn_rota_roster.rotation_payload` (a write-on-compute cache that isn't durably
persisted, so a cold read usually sees it blank).

Time off and "Provide coverage" do **not** disturb this lookup (tested live on a PDI,
both engines): the pick stayed the same user at the same instant with a coverage
span or a time-off span for the on-call member in place. Coverage comes back as its
own `roster_schedule_span` row, which the `table === 'cmn_rota_member'` filter drops,
and time off as a separate `timeoff` row while the member's own `cmn_rota_member`
span stays in place -- so the lookup reports the *nominal* rotation, not a
substitute. One gap: on the old engine a time-off span inserted by script did not
appear even after its schedules were regenerated, so time off created through the UI
on an old-engine rota is not confirmed -- it was not observed to move the pick either.

**Falls back** to the date-math estimate when `getSpans()` resolves nothing for the
roster (a brand-new roster with no computed schedule, an error, or an on-call user who
isn't among the roster's active members) -- logged, not silent. When ground truth
*is* found but disagrees with the date-math estimate, that disagreement is logged too
(a useful signal that membership has changed since `rotation_start_date`).

**Scope**: only the plain one-roster-per-event path (`_buildEvent`). Deliberately not
applied to `_buildAlternatingEvent` or `_buildEveryMemberEvent` -- both build member
order from something other than a single roster's own rotation math, so there is no
single roster's ground truth that would be the right one to check.

#### Handoff weekday (`dow_for_rotate`)

Rotating the array changes who is first, not which weekday a handoff lands on --
that comes from `start_time`'s weekday. The roster form's **"Day of week for
rotation"** (`cmn_rota_roster.dow_for_rotate`, 1=Mon..7=Sun; the sibling
`rotation_start_dow` is a constant `1` and is ignored) is the weekday ServiceNow
actually hands off on. Confirmed by experiment on a PDI: with a Wednesday
`rotation_start_date` and rotate-on Monday, ServiceNow's own per-member schedules
start the first member's turn on the Monday on/before the start date and run
Monday-to-Monday from there -- the first member owns that whole block.

`_rotationAlignment` replaces the plain offset for **weekly-interval rosters whose
window covers every day of the week**: it snaps the block grid to the
`dow_for_rotate` weekday on/before `rotation_start_date`, then moves the event's
`start_time` back by whole local days (DST-safe, via `_shiftAnchorLocalDays`) to the
grid-aligned date at or before the window's own anchor and rotates the members for
the blocks crossed. Blank/invalid `dow_for_rotate` falls back to the start date's own
weekday, i.e. no handoff-day change. The log notes when a `start_time` is moved.

**Scope:** daily-interval rosters and windows restricted to specific days (BYDAY
patterns such as weekdays-only) keep the previous offset-only behavior -- their
handoff weekday is not shifted. Checked offline against a real customer export by
simulating which member/weekday PagerDuty would show at every ServiceNow turn start:
no regressions (111 of 122 turn starts matched before and after; the rest are
pre-existing mismatches unrelated to the weekday), and the one roster whose
configured `dow_for_rotate` differed from the window's anchor weekday (Global
Middleware Support) had its `start_time` weekday moved from Monday to Thursday to
match, with member/turn agreement unchanged.

### Coverage overrides ("Provide coverage")

ServiceNow stores a one-off "Provide coverage" shift as a `roster_schedule_span`
(`type=on_call`, `roster` + `user` set, living on the covering user's own schedule),
so none of the rota/roster queries can see it. Read from ServiceNow's own on-call
resolver (`OnCallRotationSNC._checkForOverrideMemberByRoster`), it is an **override**:
while the span is active, that user *replaces* whoever the roster's rotation says is
on call for that roster -- they need not be a roster member. (Found from a real
customer export: one span, Joy Navarra, on the Major Incident NA Primary roster
for Monday 2026-10-26 12:00:30-21:00:30Z -- exactly one occurrence of the NA window --
created 2026-09-24. She belongs to the EMEA rota, not NA Primary.)

The sync writes each such span as a **v3 override** on the rotation built for that
roster (`POST v3/schedules/{id}/overrides` with `rotation_id` + `overriding_member`).
Confirmed live against PagerDuty: an override replaces the scheduled person during
its overlap with that rotation's shifts and does nothing outside them, so a span
wider or narrower than the rotation window behaves like ServiceNow's. After the
schedule's events are rebuilt, `_reconcileOverrides` lists the schedule's unfinished
overrides and makes them equal the desired set -- creating missing ones, deleting ones
whose span is gone or changed. Verified on a PDI: created, idempotent on a second
sync (it survives the event delete/recreate), and removed when the span was deleted.

- Only spans that haven't ended yet are synced; past ones are ignored (PagerDuty
  won't delete past overrides anyway, and deleting an in-flight one just truncates it
  to now, which the reconcile step ignores).
- An override that is already in progress is stored by PagerDuty with the time it was
  created as its start, not the start sent (confirmed live). The reconcile matches
  in-progress overrides without their start, so they are kept rather than cut short
  and re-created on every sync.
- Deleting an override that was already cut short gets 400 / code 4004 "Override Has
  Ended"; that counts as already gone. The reconcile reads its own "now" (earlier
  steps of the same sync cut overrides short after the sync started), and a failed
  delete is logged and skipped so it can't stop the creates. Before 24.9 that one
  error aborted the reconcile, so every other sync dropped in-progress coverage.
- **An override added by hand in PagerDuty on a synced schedule is removed on the
  next sync**, same "the sync owns this schedule" rule as its rotations.
- The covering user must have a PagerDuty user with the same email; otherwise the span
  is skipped with a warning (an override to the fallback user would be wrong).
- Failures here are logged and don't abort the group's sync.

**Not synced (each logged as a warning, never silently dropped):**
- `type=time_off` spans. ServiceNow skips the person who is off and pages the *next*
  member in roster order instead; that isn't a plain override and isn't implemented.
- Repeating coverage spans (`repeat_type` set).
- Spans with no roster (a group-wide fallback in ServiceNow).
- Rosters with no rotation of their own in PagerDuty: a single named person, or a
  roster folded into a simultaneous (every_member) event, where an override would
  have to say which member it replaces.

### Architecture notes

- **One schedule per escalation tier, one rotation per logical event within it.** A
  v3 rotation can only hold a single event (one timeline) -- PagerDuty rejects a
  second overlapping event in the same rotation regardless of whether their
  day/time patterns actually conflict, checking only the effective_since/
  effective_until window. So each distinct shift pattern this port needs to express
  gets its own rotation inside the schedule, not its own schedule.
- **Every event is built in its own rota's time zone.** PagerDuty evaluates an event's recurrence, weekdays and daylight saving, in
  the event's own `time_zone`, not in the schedule's. A schedule that covers several regions (an escalation tier of regional
  managers, a follow-the-sun level) therefore gets each event in the zone of the rota it came from (confirmed against
  PagerDuty: with one shared zone, a 09:00-17:00 London window stayed 08:00-16:00 UTC through the winter, and a Manila window fell
  on Tue-Sat). Each rota's zone is mapped first: see
  **Time zones** below. Rotas are only merged into one event (alternating pairs, simultaneous
  windows) when they also share a zone. The schedule's own zone is the first rota's and is cosmetic.
- **Time zones.** ServiceNow stores a Java time zone ID (632 of them; an instance's choice list shows a subset). PagerDuty
  accepts only the 141 identifiers on its [Types page](https://docs.pagerduty.com/developer/types), and rejects other valid IANA
  names (confirmed live: `Asia/Manila`). `tz/BuildTzMapping.java` compares every Java ID with every PagerDuty zone by offsets
  and DST transitions (2025-2039) and writes three tables into the generated block at the end of `PagerDutySync.js`:
  `TZ_CANONICAL_ALIASES` (460 IDs with an exact equivalent, e.g. `US/Eastern` -> `America/New_York`, `IST` -> `Asia/Kolkata`,
  `Asia/Manila` -> `Asia/Singapore`, `UTC` -> `Etc/UTC`), `TZ_APPROXIMATE_ALIASES` (31 IDs PagerDuty has no equivalent for, e.g.
  `Australia/Lord_Howe`, `Pacific/Kiritimati`, `America/Havana`: the nearest zone is used and the sync logs
  `event=time_zone_approximated`), and `STANDARD_UTC_OFFSET_SECONDS` (PagerDuty's list). A zone in none of them is sent
  unchanged with `event=time_zone_unknown`. The full comparison is in `tz/mapping.tsv`. When PagerDuty's list changes, update
  `tz/pagerduty_zones.txt` and run `java tz/BuildTzMapping.java` from the repo root (JDK 17+), then `npm test`; the tests check every
  mapping against Node's ICU time zone data as an independent source.
- **`assignment_strategy` replaces two v2-model workarounds natively**:
  `rotating_member_assignment_strategy` (with `shifts_per_member`) expresses
  alternating-team rotations (e.g. week-on/week-off pairs), and
  `every_member_assignment_strategy` expresses "these people should page together."
- **Escalation policies stay on the classic v2 API**; only the schedules they target
  are v3, referenced via `type: 'schedule_v3_reference'`.
- **Every sync ends every active event on a schedule and creates a replacement**,
  rather than patching in place -- v3 only allows changing `effective_until` on an
  already-active event via `PUT`, so a plain in-place update can't reliably apply a
  roster/shape change. Ending (not deleting) keeps the schedule's past. Nothing is
  matched by event name to decide what to keep, so a rename, typo or duplicate name
  can't strand a layer; the replacement goes into the same rotation when one is free
  (preferring one that held the same event name), so rotations don't pile up. Empty
  rotations (leaked layers, no history) are deleted, upcoming overrides first --
  PagerDuty orphans an override whose rotation is deleted and then won't delete it.
  Tradeoffs: no continuity of PagerDuty event id across syncs, and each rotation
  accumulates one ended event per sync (57 in a row worked in testing; no cap found).
  An event is ended by `PUT` with the event body as `GET` returns it; if that fails
  the event is deleted instead.
- **PagerDuty sometimes keeps an ended event on call** (confirmed on a dev domain, 2026-11:
  39 events ended across 3 runs, about 30% stayed in `GET /oncalls`, the data paging uses,
  every day from when they were created, while `GET` of the event showed `effective_until`
  in the past). Nothing about the event predicted it: members, strategy, inside or outside
  a shift, `effective_until` sent in the past or the future. `final_schedule` is not a
  reliable signal (it showed some of these and hid others). An ended event can't be deleted
  (`2004 effective_until in the past`); deleting its **rotation** clears it. So right after
  ending a schedule's events, when nothing on it should be on call, the sync waits 1 second
  (`STILL_ON_CALL_WAIT_MS`), lists `/oncalls` for that schedule for the next 7 days, and
  deletes every fully-ended rotation whose member is still listed (upcoming overrides
  first), logging `event=ended_event_still_on_call`. Those rotations lose their history and
  are not reused. Rotations ended by an earlier run are checked the same way, so leftovers
  from before 24.8 are cleaned up on the next sync. `/oncalls` only reports schedules that a
  policy targets, which every synced schedule is after its first sync. A failure here is
  logged and the sync carries on.

### Coverage window repeat types

`cmn_schedule_span.repeat_type` is a choice field with 10 real values; only some are
readable by `_computeCoverageWindow`'s `days_of_week`/weekly-BYDAY translation, since
that translation only has a representation for a plain "N specific days of the week,
one time-of-day window" shape.

| value | label | supported? |
|---|---|---|
| `daily` | Daily | yes |
| `weekly` | Weekly | yes |
| `weekdays` | Every Weekday (Mon-Fri) | yes |
| `weekends` | Every Weekend (Sat, Sun) | yes |
| `weekMWF` | Every Mon, Wed, Fri | yes |
| `weekTT` | Every Tue, Thu | yes |
| `NULL_OVERRIDE` | Does not repeat | no |
| `monthly` | Monthly | no |
| `yearly` | Yearly | no |
| `specific` | Specific | no |

The "yes" rows are all the same day-of-week-bitmask shape (`_decodeDaysOfWeek` on
`days_of_week`, regardless of which of these six values got the row there -- the
label just reflects which UI preset was clicked, not a different underlying
representation), so they're accepted together in `_computeCoverageWindow`'s
`repeat_type IN (...)` query. **A span whose `repeat_type` isn't in that query is
silently invisible** -- not skipped-with-a-warning, just never read at all -- and
every caller then treats the rota as having no coverage window and substitutes
`_defaultAlwaysOnWindow`'s 24/7-every-day default. Confirmed live: this is exactly
what happened to Hardware (US) (`weekdays`) and, via a second bug
(`MAX_RESTRICTED_WINDOW_HOURS`, see below), Hardware (Weekend) (`weekly` but a
~48.5h span) before both were fixed -- an 8.5h/day window and a weekly Friday
handoff both silently became "on call 24/7, rotating daily," with nothing in the
sync log calling it out.

The "no" rows are a genuinely different shape (month-of-year, day-of-month, or an
explicit date list, not a day-of-week set) that `_decodeDaysOfWeek` and the
weekly-BYDAY RRULE builder (`_rruleForWindow`) have no representation for --
supporting them isn't a one-line query change like the six "yes" values were,
it needs real design work on how a monthly/yearly/one-off pattern maps to a v3
rotation's `recurrence` RRULE. As of this writing, no real on-call rota's schedule
in this instance actually uses `monthly`/`yearly`/`specific`/`NULL_OVERRIDE` --
those three values *do* have real rows in `cmn_schedule_span` elsewhere (20
`yearly`, 1 `monthly`), but only on schedules unrelated to any `cmn_rota` (SLA/
maintenance-window schedules, not on-call), which this sync never reads regardless.

Also worth knowing: `MAX_RESTRICTED_WINDOW_HOURS` (currently 72) caps how long a
single span's computed duration can be before `_computeCoverageWindow` discards it
as probable bad data (misordered start/end producing a nonsensical multi-day
span). A genuinely longer intentional window -- a long-weekend block spanning more
than 3 days, say -- would hit this same silent-discard-to-24/7 failure mode again.

**`repeat_until`**: a real `cmn_schedule_span` field (compact `YYYYMMDD`,
`'00000000'` sentinel for "no end date"). Someone ending a rotation by setting it
in the past (rather than deactivating the rota/roster, which stays `active=true`)
used to have that pattern read as an ongoing recurrence forever. A span whose
`repeat_until` has passed is now excluded, and **a rota whose usable recurring
spans have all expired is dropped from the sync entirely** (`_dropExpiredRotas`,
logged as `skipping rota "<name>": every recurring span ... has a repeat_until in
the past`) -- it is deliberately *not* treated like a rota with no window
configured. The first version of this fix did fall through to
`_defaultAlwaysOnWindow`'s 24/7 default, and a customer's real data showed why
that's wrong: the ended regions kept paging around the clock, *and* a missing
window flips the whole group to `needs_review` (`_classifyGroup`), which used to
rename its escalation policy and schedules and fork a duplicate set in PagerDuty.
Any PagerDuty rotation an expired rota left on a schedule found by name is removed
by `_upsertScheduleV3`'s "no longer produced by this sync" cleanup. If every rota
in a group has expired, the group is left untouched that run (logged as a warning)
rather than pushing an empty policy.

### Custom escalation

`cmn_rota.use_custom_escalation` is read and honored (skip that rota's `catch_all`
entirely when computing `_buildCatchAllRule`), but there is no additional data
behind it to sync. Confirmed via the `cmn_rota` form's UI Policies rather than
guessed: the "Custom Escalation Hide Fields" policy (`use_custom_escalation=true`)
only hides the `catch_all` field -- it's presented as an *alternative* to
`catch_all`, not an additional structured ruleset. The likely-sounding
`cmn_rota_escalation` table is a red herring: it's part of ServiceNow's generic
event-notification framework (fields like `event_name`/`script_name`/`trigger`),
unrelated to on-call rotas, not referenced by `cmn_rota` anywhere, and empty in
this instance. So when a rota has `use_custom_escalation=true`, its real escalation
logic -- whatever it is -- lives entirely outside ServiceNow (a manual process, an
external system, tribal knowledge) and this sync has no data to read for it; the
best it can do, and now does, is not apply a stale/irrelevant `catch_all` value
that ServiceNow's own form no longer surfaces as active configuration once that
checkbox is on.

Before 24.8 the flag was read as `getValue('use_custom_escalation') === 'true'`, but
`GlideRecord.getValue()` returns `"1"`/`"0"` for booleans (the On-Call Config export shows
`"1"`), so it was never true and custom-escalation rotas still got a catch-all rule. In the
exports so far that affected Global Virtual Server Infrastructure's "On-Call" rota
(`individual`) and a Wintel rota (`all`, which isn't built into a rule anyway).

### Known limitations

- **`cmn_rota.catch_all`**: `group_manager` and `individual` are implemented.
  `all` ("Notify All") is detected and logged but not yet built into a rule -- it
  needs `catch_all_roster`'s members resolved and turned into an
  `every_member_assignment_strategy`-style "page together" target (confirmed via
  the form's own UI Policy that `all` means everyone in one specific,
  explicitly-chosen roster, not the group's whole membership), which is more
  work than the single-field lookup `individual` needed. ServiceNow scopes a
  catch-all to the rota it is configured on (the escalation plan comes from
  whichever rota is in force, and the catch-all step from that rota's own fields
  -- `OCEscalationPathUtilSNC._getCatchAllDetails`). For follow-the-sun groups
  `_buildScopedCatchAllRule` mirrors that: a `<group> - catch-all` schedule with
  one event per catch-all rota, restricted to that rota's coverage window, with
  that rota's catch-all person as sole member; rotas with no catch-all add no
  event, so nobody is paged at that step during their window (e.g. NA =
  `group_manager`, EMEA = none -> manager only during NA hours). Single-region
  and needs-review groups still use the flat always-on `_buildCatchAllRule`
  (single-winner: `group_manager` over `individual`). `catch_all_wait_time`
  (30-minute default when blank) sets the rule's delay; across several
  catch-all rotas in one group the largest wins, since one PagerDuty rule has
  one delay. The `x_pd_integration.sync_escalation_delay_override` property, when
  set, replaces this and every roster delay (see
  [Escalation delay override](#escalation-delay-override)).
- **`GlideScheduleDateTime` is undocumented** (absent from ServiceNow's official
  scoped `GlideDateTime` API reference) but is what `_localizedIso`/
  `_tzOffsetSecondsFromUtc` rely on for DST-aware local-to-UTC conversion, since
  `session.setTimeZoneName()` and `gs.dateDiff()` are both blocked by function
  fencing in this scoped app. A hardcoded `STANDARD_UTC_OFFSET_SECONDS` table
  (standard-time only) is kept as a fallback if it ever throws or misbehaves for a
  given zone.
- **Debounce**: handled by the pending-sync queue on `u_pagerduty_sync_group` (see
  "Debounced sync queue"). A rota moved between groups marks both only if the Business
  Rule sees `previous`; a record whose group can't be resolved (e.g. already deleted) is
  not marked.
- **Event id churn**: every sync gives each managed event a fresh PagerDuty id (see
  "Architecture notes" above) -- nothing downstream should depend on a stable event
  id across syncs.
- **Rate limits**: a full `syncAll()` makes on the order of 10 sequential PagerDuty
  API calls per group. `x_pd_integration.PagerDuty_REST` already retries a 429 up to
  3 times with backoff.
- **PagerDuty's `?query=` search parameter doesn't reliably match names containing
  `[`/`]`** (every name this port creates has brackets, per the naming convention
  above) -- `_findByName`/`_findScheduleV3ByName` don't use it; they page through
  the full list and rely on an exact client-side match instead.
- **Ground-truth on-call lookup adds one `OCRotationV2.getSpans()` call per rota per
  sync** (memoized across that rota's rosters; a second call per roster only when
  nothing is on call at the exact instant) -- not expected to be significant next to the
  PagerDuty API calls a sync already makes, but not separately measured against a large
  rota either.

### Fix scripts

The update set already contains everything these scripts create. They are a repair path (for example, if the scheduled jobs didn't arrive) and a way to install the pieces by hand. Run them in **Scripts - Background in Global scope** (check the application picker).

Two Scripts - Background (Global scope) scripts create the tables and rules this port
needs, so none of that is built by hand. Both follow the same conventions:

- **`DRY_RUN = true` by default.** A dry run only prints what it *would* do; set it to
  `false` at the top of the script and run again to apply.
- **Safe to re-run.** Every step checks first; something that already exists is reported
  and left exactly as it is. Neither script edits or deletes anything.
- Both finish with a verification step (when applied) that confirms the records exist.

#### `fix_script_create_sync_group_table.js`

Creates the `u_pagerduty_sync_group` table ("PagerDuty Sync Group"; not extendable, admin-only
by default -- add ACLs/roles to taste) and every column in the tables below. If the table
already exists (e.g. you made it by hand with just `u_group`) it adds only the missing columns.
It also creates a `before` insert/update Business Rule, "PagerDuty Sync Group - Unique Group",
that rejects a second row for the same group. After applying, it checks that `GlideRecord` can see every column; if it can't, the table cache
may need a moment -- re-run to re-check.

Not covered: a form/list layout. Configure one (at minimum `u_group` and the `u_last_*`
columns) and hide `u_claim_token`. Then add one row per group to manage.

#### `fix_script_create_sync_queue_rules_and_jobs.js`

Creates the debounced-sync-queue plumbing (see "Debounced sync queue"). Records are matched
by name.

Business Rules (`sys_script`) -- all `before` insert/update/delete, order 100, Active, advanced.
They only call `markPendingForRecord(current, previous)`, never PagerDuty, so they are safe to
leave active:

| Name | Table | Condition |
|---|---|---|
| PagerDuty Sync Pending - Rota | `cmn_rota` | |
| PagerDuty Sync Pending - Roster | `cmn_rota_roster` | |
| PagerDuty Sync Pending - Member | `cmn_rota_member` | |
| PagerDuty Sync Pending - Schedule Span | `cmn_schedule_span` | |
| PagerDuty Sync Pending - Coverage | `roster_schedule_span` | `type=on_call` |

Scheduled Jobs (`sysauto_script`):

| Name | Runs | Script | Created |
|---|---|---|---|
| PagerDuty Sync - Process Pending | every hour | `new global.PagerDutySync().processPending();` | **Inactive** -- activating it is what lets edits reach PagerDuty |
| PagerDuty Sync - Nightly Catch-All | daily at `NIGHTLY_RUN_TIME` (default `02:00:00`, in the job's time zone setting) | `new global.PagerDutySync().markAllPending();` | Active (only marks groups pending) |

The scripts call `global.PagerDutySync` and the records are created explicitly in Global scope, so they work whatever application scope your session is in (a job created while the PagerDuty app's scope was selected fails with "PagerDutySync undefined, maybe missing global qualifier").

Requires `PagerDutySync` (v23+) and the sync-state columns to exist before the rules are
useful, though creating the records doesn't depend on them.
