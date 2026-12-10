var PagerDutySync = Class.create();
PagerDutySync.prototype = {
    initialize: function() {
        // These two come first: the constructor itself logs (below), and every log line carries them.
        this.LOG_SOURCE = 'PagerDutySync';
        // Bumped by hand on every real change to this file (not tied to git or any
        // other version control this port doesn't have visibility into on a
        // customer's instance) -- exists purely so a run's own log output says,
        // unambiguously, which exact version of this script actually executed.
        // Confirmed live this matters: a stale/duplicate Script Include, or a
        // fix script run before an update was actually saved, can otherwise look
        // identical to a real fix failing -- see VERSION_LOGGED_AT below.
        this.VERSION = 'v24.9-2026-12-09-in-progress-override-fix';

        // Which groups this port manages is data now, not code -- see isEnrolled()
        // and _enrolledGroupNames() below, which read the u_pagerduty_sync_group
        // table (Global scope, one row per enrolled sys_user_group). Presence = this
        // group's on-call comes from ServiceNow and gets overwritten in PagerDuty on
        // every sync; absence = untouched. See README.md for how to create the table.
        this.SYNC_GROUP_TABLE = 'u_pagerduty_sync_group';

        // Every schedule/escalation policy this port creates or updates gets this
        // prefix, so anyone scanning PagerDuty's UI can immediately tell which
        // objects are ServiceNow-managed (and, since PD sorts lists alphabetically,
        // they cluster together instead of being scattered through the full list).
        this.SYNCED_NAME_PREFIX = '[ServiceNow Sync v3] ';
        this.SYNCED_DESCRIPTION = 'Managed by ServiceNow on-call sync (PagerDutySync, v3 shift-based ' +
            'schedules exploration). Changes made directly in PagerDuty will be overwritten on the next sync.';

        // Reuses the app's own "Default PagerDuty User ID to use if auto-provisioning
        // is disabled" property instead of a separate one-off property for this port
        // -- same fallback-user concept the app already uses elsewhere (see
        // PagerDuty.defaultUserID and PagerDutyProvisioning's group provisioning),
        // already configured on this instance, no second ID to keep in sync.
        this.FALLBACK_USER_ID = gs.getProperty('x_pd_integration.default_user');
        if (!this.FALLBACK_USER_ID) {
            this._log('warn', 'PagerDutySync: x_pd_integration.default_user is not set; events with no active or ' +
                'resolvable member will be built with a blank user id, which PagerDuty will reject');
        }

        // Cosmetic only
        this.ROLE_CANONICALIZATION = {
            'Primary': 'Primary',
            'Secondary': 'Secondary',
            'Tertiary': 'Tertiary',
            'Regional DBA Manager': 'Regional DBA Manager',
            'Regional DBA manager': 'Regional DBA Manager',
            'Regional DBA Manger': 'Regional DBA Manager',
            'Regional DBA manger': 'Regional DBA Manager',
            'DBA Chapter Lead': 'DBA Chapter Lead',
            'DBA Chapter lead': 'DBA Chapter Lead',
            'DBA ChapterLead': 'DBA Chapter Lead',
            'Chapter Lead': 'Chapter Lead'
        };

        // Time zone tables (TZ_CANONICAL_ALIASES, TZ_APPROXIMATE_ALIASES, STANDARD_UTC_OFFSET_SECONDS) are
        // generated -- see the GENERATED TIME ZONE TABLES block at the end of this file.
        this._tzWarned = {};

        // Default for escalation_policy.num_loops; x_pd_integration.sync_num_loops overrides
        // it (see _numLoops). PagerDuty accepts 0-9.
        this.NUM_LOOPS = 2;
        this.MAX_NUM_LOOPS = 9;
        this.CATCH_ALL_DELAY_MINUTES = 30;
        // _removeStillOnCallRotations: how long to wait after ending events before asking
        // /oncalls what is still on call, and how far ahead to look.
        this.STILL_ON_CALL_WAIT_MS = 1000; // stray entries were already listed 0.2s after the last end PUT, unchanged at 30s
        this.STILL_ON_CALL_LOOKAHEAD_DAYS = 7;
        // cmn_rota.catch_all is a choice field -- like repeat_type and
        // rotation_interval_type before it, its real internal values don't match
        // the capitalized display labels ('Notify Group Manager' etc.) this was
        // originally written against. Confirmed live via sys_choice: the actual
        // values are 'group_manager', 'all', 'individual'. Only 'group_manager'
        // is handled -- with the wrong string, this matched NOTHING in real data,
        // meaning the catch-all feature silently built no rule for any of the 16
        // rotas (across several groups, not just Wintel) actually configured with
        // it.
        //
        // 'individual' now handled too -- confirmed via cmn_rota's own "Catch-All
        // is Individual" UI Policy (condition catch_all=individual, action makes
        // catch_all_member visible AND mandatory) that it's a direct reference to
        // one named sys_user, not a roster or group lookup. Resolved through the
        // same email->PD-user path as every other user reference in this file.
        //
        // 'all' ("Notify All") is still unhandled -- a rota using it still logs a
        // warning instead of silently doing nothing. Its own UI Policy proves the
        // earlier guess in this comment ("presumably every member of the
        // assignment group") was wrong: it makes catch_all_roster visible and
        // mandatory, i.e. "all" means every member of one specific, explicitly
        // chosen roster, not the group's whole membership. Building it needs that
        // roster's members resolved and turned into an every_member_assignment_
        // strategy-style "page together" target (see Architecture notes in the
        // README), not a simple group-wide broadcast -- bigger than the one-field
        // lookup 'individual' needed, scoped separately.
        this.HANDLED_CATCH_ALL_TYPES = {'group_manager': true, 'individual': true};
        // A sanity ceiling on a single cmn_schedule_span's computed duration, meant
        // to catch a genuine data problem (e.g. start/end misordered across days,
        // producing a nonsensical multi-day "duration"). Was 20 -- too strict:
        // confirmed live on real data that a legitimate all-day rotation
        // (days_of_week=1234567, 00:00:00-23:59:59, ServiceNow's own way of
        // representing "all day") computes to 86399 seconds = 23.9997h, which is
        // >= 20 and was being silently filtered out, leaving zero usable windows
        // and _computeCoverageWindow returning null for an entirely valid rota.
        // 24 lets a real all-day span through while still rejecting anything
        // that's actually too long to be a single day's window.
        //
        // Raised to 72 -- 24 was too strict in the other direction: confirmed live
        // that Hardware (Weekend)'s span is a legitimate ~48.5h block (Fri
        // afternoon through Sun afternoon Pacific, repeat_type='weekly',
        // days_of_week naming a single weekday), not bad data. At 24h that got
        // filtered out the same way the 20h ceiling used to filter out real
        // all-day spans -- includeWindows ended up empty, _computeCoverageWindow
        // returned null, and the caller substituted _defaultAlwaysOnWindow's 24/7-
        // every-day default, turning a weekly ~2-day weekend block into a daily
        // rotation through every member. 72h covers a Fri-Sun style block with
        // headroom; a span longer than that is still almost certainly misordered
        // start/end data rather than an intentional shift.
        this.MAX_RESTRICTED_WINDOW_HOURS = 72;

        // Monday=1 .. Sunday=7, matching _decodeDaysOfWeek's convention -- confirmed
        // against real data (Wintel's "Su-We-Th-Fr" rota has days_of_week digits
        // that decode to {3,4,5,7} under this mapping, i.e. Wed/Thu/Fri/Sun).
        this.RRULE_DAY_CODES = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'];

        // Arbitrary, fixed, stable reference instant used only when a roster has
        // neither a real rotation_start_date/rotation_start_time NOR a coverage
        // window to anchor its rotation phase to (see _rotationPhaseAnchorIso) --
        // confirmed this happens on real data (a "Daily Rotation" roster with both
        // fields blank produced an invalid "0002-11-30" effective_since before this
        // existed). Deliberately not "now" (asOf) -- using the sync time as the
        // phase anchor would reset which member looks "current" on every re-sync.
        this.FIXED_FALLBACK_ANCHOR_ISO = '2020-01-06T00:00:00Z'; // arbitrary Monday

        this._placeholderCounter = {schedule: 0, escalation_policy: 0};

        // Debounced sync queue (see markPending / processPending below). All of the
        // per-group state lives as columns on u_pagerduty_sync_group itself.
        // A change must be this old (seconds since the LAST change to the group)
        // before the scheduled job syncs it -- a burst of edits becomes one sync.
        this.QUIET_PERIOD_SECONDS = 120;
        // ...but never wait longer than this since the FIRST un-synced change, so a
        // constant stream of edits can't postpone a sync forever.
        this.MAX_WAIT_SECONDS = 600;
        // A running-lock older than this is assumed to belong to a crashed run.
        this.STALE_LOCK_SECONDS = 900;
        // Delay before retry after the 1st, 2nd, 3rd+ consecutive failure.
        this.RETRY_BACKOFF_MINUTES = [5, 15, 60];
        // processPending stops starting new groups after this long, leaving the rest
        // for the next hourly run.
        this.MAX_RUN_SECONDS = 240;
        // Columns processPending/markPending need on SYNC_GROUP_TABLE.
        this.SYNC_STATE_FIELDS = ['u_pending_since', 'u_last_change', 'u_running_since', 'u_claim_token',
            'u_retry_after', 'u_last_attempt', 'u_last_result', 'u_last_message', 'u_last_success',
            'u_consecutive_failures'];

    },

    // Logs VERSION and the exact server date/time this call started, before
    // anything else runs (so it's the first thing in the log even if a later
    // step throws) -- called at the top of every public entry point. Answers
    // "which code, and when" with certainty, independent of a Script Include's
    // own sys_updated_on (which reflects when it was saved, not which copy of
    // it a given run actually executed -- the two can diverge if there's a
    // stale duplicate, or if a run was kicked off from cached/queued state).
    // ------------------------------------------------------------------------------
    // LOGGING
    //
    // Every line this port writes goes through _log/_logEvent, so one search finds all of it:
    //   - Source is "PagerDutySync" (System Logs > System Log > All, or the PagerDuty Sync > Sync Log
    //     module). gs.log/logWarning/logError take a source; gs.info/warn do not (their 2nd argument
    //     is a message parameter). They exist in Global scope, which is where this runs.
    //   - The message starts with "[PDSync <version> <run id> <group>] #<line> ", so a single sync can
    //     be pulled out by its run id even when the log is exported without the Source column.
    //   - Decisions are written as `event=<name> key=value ...` lines (classified, roster_ignored,
    //     fallback_user, ...), easy to grep.
    // ------------------------------------------------------------------------------

    _log: function(level, message) {
        var text = String(message).replace(/^PagerDutySync: /, '');
        this._logLine = (this._logLine || 0) + 1;
        var line = '[PDSync ' + this._shortVersion() + ' ' + (this._runId || '-') + (this._logGroup ? ' ' + this._logGroup : '') +
            '] #' + ('000' + this._logLine).slice(-3) + ' ' + text;
        // Logging must never break a sync: if a sourced method is missing or throws, fall back to
        // gs.info/warn/error (Source then reads "*** Script" but the line is still found by its prefix),
        // and if even that throws, drop the line.
        try {
            if (level === 'error' && typeof gs.logError === 'function') gs.logError(line, this.LOG_SOURCE);
            else if (level === 'warn' && typeof gs.logWarning === 'function') gs.logWarning(line, this.LOG_SOURCE);
            else if (level === 'info' && typeof gs.log === 'function') gs.log(line, this.LOG_SOURCE);
            else gs[level](line);
        } catch (e) {
            try { gs[level](line); } catch (e2) { /* nothing left to try */ }
        }
    },

    // _logEvent('warn', 'roster_ignored', {rota: 'Americas', roster: 'Quinary', order: 500}) writes
    // `event=roster_ignored rota=Americas roster=Quinary order=500`. Values with spaces or quotes are quoted.
    _logEvent: function(level, event, fields, text) {
        var parts = ['event=' + event];
        for (var k in fields) {
            if (!fields.hasOwnProperty(k)) continue;
            var v = String(fields[k]);
            parts.push(k + '=' + (/^[A-Za-z0-9_.:@\/-]+$/.test(v) ? v : '"' + v.replace(/"/g, '\\"') + '"'));
        }
        this._log(level, parts.join(' ') + (text ? ' -- ' + text : ''));
    },

    // Every place the fallback user stands in for someone gets one `event=fallback_user` line per run
    // (deduplicated by reason + context + email), saying why and where. Without this a sync that
    // silently substituted the fallback user looked identical to a correct one.
    _noteFallback: function(reason, context, email) {
        var key = reason + '|' + context + '|' + (email || '');
        this._fallbackSeen = this._fallbackSeen || {};
        if (this._fallbackSeen.hasOwnProperty(key)) return;
        this._fallbackSeen[key] = true;
        this._logEvent('warn', 'fallback_user', {reason: reason, context: context, email: email || '', fallback_user: this.FALLBACK_USER_ID});
    },

    _rosterContext: function(rotaName, rosterName) {
        return 'roster "' + (rotaName ? rotaName + ' / ' : '') + rosterName + '"';
    },

    _shortVersion: function() {
        return String(this.VERSION).split('-')[0];
    },

    // One id per run of an entry point, shared by every line of it (a processPending run covers
    // several groups; each line also names its group).
    _logVersionAndStart: function(entryPoint) {
        if (!this._runId) {
            this._runId = Math.floor(Math.random() * 0x1000000).toString(16);
            this._runId = ('000000' + this._runId).slice(-6);
            this._logLine = 0;
            this._fallbackSeen = {};
        }
        this._logEvent('info', 'run_start', {entry: entryPoint, version: this.VERSION, server_time_utc: new GlideDateTime().getValue()});
    },

    // ------------------------------------------------------------------------------
    // PUBLIC ENTRY POINTS
    // ------------------------------------------------------------------------------

    // Sync every enrolled group (see u_pagerduty_sync_group). dryRun defaults to true
    // for safety when called programmatically (e.g. from a Background Script); UI
    // Actions should pass false explicitly once they've been tested.
    syncAll: function(dryRun) {
        this._logVersionAndStart('syncAll');
        dryRun = (dryRun === false) ? false : true;
        var asOf = new GlideDateTime();
        var collected = {schedules: [], escalation_policies: [], overrides: []};
        var groupNames = this._enrolledGroupNames();
        collected.errors = [];
        for (var i = 0; i < groupNames.length; i++) {
            // One group failing (e.g. a rejected v3 write) must not stop the groups after it.
            try {
                this._syncOneGroup(groupNames[i], asOf, dryRun, collected);
            } catch (groupError) {
                this._log('error', 'PagerDutySync.syncAll: "' + groupNames[i] + '" failed, continuing with the next group: ' + groupError);
                collected.errors.push({group: groupNames[i], error: String(groupError)});
            }
        }
        this._log('info', 'PagerDutySync.syncAll ' + (dryRun ? '[DRY RUN] ' : '[LIVE] ') +
            'complete: ' + collected.schedules.length + ' schedule action(s), ' +
            collected.escalation_policies.length + ' escalation policy action(s), ' +
            collected.overrides.length + ' coverage override(s)');
        this._log('info', 'event=payload scope=all ' + JSON.stringify(collected, null, 2));
        return collected;
    },

    // Sync a single group by its exact name (must be enrolled in u_pagerduty_sync_group).
    syncGroup: function(groupName, dryRun) {
        this._logVersionAndStart('syncGroup(' + groupName + ')');
        dryRun = (dryRun === false) ? false : true;
        if (!this.isEnrolled(groupName)) {
            this._log('warn', 'PagerDutySync.syncGroup: ' + groupName + ' is not enrolled in ' +
                this.SYNC_GROUP_TABLE + '; nothing to do');
            return null;
        }
        var asOf = new GlideDateTime();
        var collected = {schedules: [], escalation_policies: [], overrides: []};
        this._syncOneGroup(groupName, asOf, dryRun, collected);
        this._logEvent('info', 'group_complete', {group: groupName, mode: dryRun ? 'dry_run' : 'live',
            schedules: collected.schedules.length, escalation_policies: collected.escalation_policies.length, overrides: collected.overrides.length});
        this._log('info', 'event=payload group="' + groupName + '" ' + JSON.stringify(collected, null, 2));
        return collected;
    },

    // Returns true if `groupName` is enrolled in u_pagerduty_sync_group. This is the
    // one place that knows what "enrolled" means -- the Business Rule and contextual
    // UI Action condition scripts call this directly instead of each keeping their
    // own copy of the check.
    isEnrolled: function(groupName) {
        if (!groupName) return false;
        var gr = new GlideRecord(this.SYNC_GROUP_TABLE);
        gr.addQuery('u_group.name', groupName);
        gr.query();
        return gr.next();
    },

    _enrolledGroupNames: function() {
        var names = [];
        var gr = new GlideRecord(this.SYNC_GROUP_TABLE);
        gr.query();
        while (gr.next()) {
            if (gr.u_group.name) names.push(gr.u_group.name.toString());
        }
        return names;
    },

    // Resolve a group to sync from a specific record -- a cmn_rota row (syncs the
    // whole group that rota belongs to, since our escalation policies are built per
    // GROUP, not per region -- there's no such thing as "just sync one region" for a
    // follow_the_sun group) or a sys_user_group row (syncs it directly if it's
    // enrolled in u_pagerduty_sync_group). Used by the contextual UI Action and the
    // Business Rule so both can share one resolution path regardless of which table
    // they fire from.
    syncForRecord: function(tableName, sysId, dryRun) {
        var groupName = null;
        if (tableName === 'cmn_rota') {
            var rotaGr = new GlideRecord('cmn_rota');
            if (rotaGr.get(sysId)) {
                groupName = rotaGr.group.name.toString();
            }
        } else if (tableName === 'sys_user_group') {
            var groupGr = new GlideRecord('sys_user_group');
            if (groupGr.get(sysId)) {
                groupName = groupGr.getValue('name');
            }
        } else {
            this._log('warn', 'PagerDutySync.syncForRecord: unsupported table ' + tableName);
            return null;
        }
        if (!groupName) {
            this._log('warn', 'PagerDutySync.syncForRecord: could not resolve a group name from ' + tableName + ' ' + sysId);
            return null;
        }
        return this.syncGroup(groupName, dryRun);
    },

    // ------------------------------------------------------------------------------
    // DEBOUNCED SYNC QUEUE
    //
    // Business Rules on the tables that feed a sync call markPending()/
    // markPendingForRecord() instead of syncing: that stamps u_last_change (and
    // u_pending_since, if nothing was already waiting) on the group's
    // u_pagerduty_sync_group row. A scheduled job calls processPending() every
    // minute, which syncs a group once its changes have gone quiet (or have waited
    // MAX_WAIT_SECONDS), records the outcome on the same row, and retries failures
    // with backoff. The UI Actions / Script Action go through syncGroupTracked() so
    // a manual sync takes the same lock and leaves the same history. See README.
    // ------------------------------------------------------------------------------

    // True if every column the queue needs exists on u_pagerduty_sync_group. Logs
    // (once per instance of this class) what's missing instead of silently no-oping:
    // GlideRecord.setValue() on a missing column is ignored without any error.
    _syncStateReady: function() {
        if (this._stateReady !== undefined) return this._stateReady;
        var gr = new GlideRecord(this.SYNC_GROUP_TABLE);
        var missing = [];
        for (var i = 0; i < this.SYNC_STATE_FIELDS.length; i++) {
            if (!gr.isValidField(this.SYNC_STATE_FIELDS[i])) missing.push(this.SYNC_STATE_FIELDS[i]);
        }
        if (missing.length) {
            this._log('error', 'PagerDutySync: ' + this.SYNC_GROUP_TABLE + ' is missing column(s) ' + missing.join(', ') +
                ' -- add them (see README, "Debounced sync queue") before using the pending-sync queue');
        }
        this._stateReady = (missing.length === 0);
        return this._stateReady;
    },

    _syncRowForGroup: function(groupName) {
        var gr = new GlideRecord(this.SYNC_GROUP_TABLE);
        gr.addQuery('u_group.name', groupName);
        gr.query();
        return gr.next() ? gr : null;
    },

    _secondsSince: function(rawDateTime, nowGdt) {
        if (!rawDateTime) return null;
        return Math.floor((nowGdt.getNumericValue() - new GlideDateTime(rawDateTime).getNumericValue()) / 1000);
    },

    // Record that something feeding `groupName`'s sync changed. No-op (returns false)
    // for a group that isn't enrolled.
    markPending: function(groupName) {
        if (!groupName || !this._syncStateReady()) return false;
        var gr = this._syncRowForGroup(groupName);
        if (!gr) return false;
        var now = new GlideDateTime().getValue();
        gr.setValue('u_last_change', now);
        if (!gr.getValue('u_pending_since')) gr.setValue('u_pending_since', now);
        // u_retry_after is deliberately left alone: a fresh edit shouldn't override the
        // failure backoff (that would hammer PagerDuty during an outage). A manual
        // "Sync" bypasses it.
        gr.update();
        return true;
    },

    // Called from the Business Rules with `current` (and `previous` when the rule
    // can see one): resolves which enrolled group(s) the changed record belongs to
    // and marks them pending. Marking the previous group too covers a rota moved
    // between groups. Returns how many enrolled groups were marked.
    markPendingForRecord: function(currentGr, previousGr) {
        var names = [];
        this._addGroupNamesForRecord(currentGr, names);
        if (previousGr) this._addGroupNamesForRecord(previousGr, names);
        var marked = 0;
        for (var i = 0; i < names.length; i++) {
            if (this.markPending(names[i])) marked++;
        }
        return marked;
    },

    _addGroupNamesForRecord: function(gr, names) {
        function add(name) {
            name = String(name || '');
            if (name && names.indexOf(name) === -1) names.push(name);
        }
        var table = gr.getTableName();
        if (table === 'cmn_rota') {
            add(gr.group.name);
        } else if (table === 'cmn_rota_roster') {
            add(gr.rota.group.name);
        } else if (table === 'cmn_rota_member') {
            add(gr.roster.rota.group.name);
        } else if (table === 'cmn_schedule_span') {
            // A rota's coverage window lives on its cmn_schedule; find the rota(s) using it.
            var scheduleId = gr.getValue('schedule');
            if (scheduleId) {
                var rotaGr = new GlideRecord('cmn_rota');
                rotaGr.addQuery('schedule', scheduleId);
                rotaGr.query();
                while (rotaGr.next()) add(rotaGr.group.name);
            }
        } else if (table === 'roster_schedule_span') {
            // Only one-off "Provide coverage" is synced (as overrides); time off is not.
            if (String(gr.getValue('type')) === 'on_call' && gr.getValue('roster')) add(gr.roster.rota.group.name);
        }
    },

    // Mark every enrolled group pending (nightly catch-all for time-based changes that
    // no edit announces: a member's from/to date arriving, a repeat_until expiring).
    markAllPending: function() {
        var names = this._enrolledGroupNames();
        var marked = 0;
        for (var i = 0; i < names.length; i++) {
            if (this.markPending(names[i])) marked++;
        }
        this._log('info', 'PagerDutySync.markAllPending: marked ' + marked + ' of ' + names.length + ' enrolled group(s) pending');
        return marked;
    },

    // Is this row due? {ok, why}. A group is due once its changes have gone quiet for
    // QUIET_PERIOD_SECONDS, or MAX_WAIT_SECONDS have passed since the first
    // un-synced change -- and it isn't locked by a live run or backing off after a failure.
    _eligibility: function(row, now) {
        var runningFor = this._secondsSince(row.getValue('u_running_since'), now);
        if (runningFor !== null && runningFor < this.STALE_LOCK_SECONDS) return {ok: false, why: 'running'};
        var retryAfter = row.getValue('u_retry_after');
        if (retryAfter && new GlideDateTime(retryAfter).getNumericValue() > now.getNumericValue()) {
            return {ok: false, why: 'backing off until ' + retryAfter};
        }
        var sincePending = this._secondsSince(row.getValue('u_pending_since'), now);
        var sinceChange = this._secondsSince(row.getValue('u_last_change') || row.getValue('u_pending_since'), now);
        if (sinceChange !== null && sinceChange >= this.QUIET_PERIOD_SECONDS) return {ok: true, why: 'quiet'};
        if (sincePending !== null && sincePending >= this.MAX_WAIT_SECONDS) return {ok: true, why: 'max wait'};
        return {ok: false, why: 'still changing'};
    },

    // The scheduled job's entry point (every hour). Live only: a dry run has no
    // business going through a queue. Returns a summary object.
    // `onlyGroups` (optional array of group names) restricts the run; the scheduled
    // job passes nothing. Exists so tests can drive the queue without touching real groups.
    processPending: function(onlyGroups) {
        this._logVersionAndStart('processPending');
        var summary = {synced: [], failed: [], skipped: [], busy: [], waiting: 0};
        if (!this._syncStateReady()) return summary;
        var startedAt = new GlideDateTime();
        var due = [];
        var gr = new GlideRecord(this.SYNC_GROUP_TABLE);
        gr.addNotNullQuery('u_pending_since');
        gr.orderBy('u_pending_since');
        gr.query();
        while (gr.next()) {
            if (onlyGroups && onlyGroups.indexOf(gr.u_group.name.toString()) === -1) continue;
            var verdict = this._eligibility(gr, new GlideDateTime());
            if (verdict.ok) due.push({sysId: gr.getUniqueValue(), name: gr.u_group.name.toString(), why: verdict.why});
            else summary.waiting++;
        }
        for (var i = 0; i < due.length; i++) {
            if (this._secondsSince(startedAt.getValue(), new GlideDateTime()) > this.MAX_RUN_SECONDS) {
                this._log('warn', 'PagerDutySync.processPending: run budget (' + this.MAX_RUN_SECONDS + 's) used up; ' +
                    (due.length - i) + ' due group(s) left for the next run');
                break;
            }
            this._log('info', 'PagerDutySync.processPending: syncing "' + due[i].name + '" (due: ' + due[i].why + ')');
            var outcome = this._runTracked(due[i].sysId, 'scheduled');
            if (outcome.status === 'success') summary.synced.push(due[i].name);
            else if (outcome.status === 'failed') summary.failed.push(due[i].name);
            else if (outcome.status === 'skipped') summary.skipped.push(due[i].name);
            else summary.busy.push(due[i].name);
        }
        this._log('info', 'PagerDutySync.processPending: ' + JSON.stringify(summary));
        return summary;
    },

    // Manual / event-driven sync of one enrolled group, going through the same lock
    // and recording the same history as the scheduled path. If a sync of this group
    // is already running, it is queued (marked pending) instead of run concurrently.
    syncGroupTracked: function(groupName) {
        this._logVersionAndStart('syncGroupTracked(' + groupName + ')');
        var row = this._syncRowForGroup(groupName);
        if (!row) {
            this._log('warn', 'PagerDutySync.syncGroupTracked: ' + groupName + ' is not enrolled in ' + this.SYNC_GROUP_TABLE + '; nothing to do');
            return {status: 'skipped', message: 'not enrolled'};
        }
        if (!this._syncStateReady()) {
            // Sync-state columns not added yet: still sync (as before the queue existed),
            // just without a lock or history. _syncStateReady() already logged what's missing.
            this._log('warn', 'PagerDutySync.syncGroupTracked: running "' + groupName + '" UNTRACKED (no lock, no history) ' +
                'because ' + this.SYNC_GROUP_TABLE + ' is missing sync-state columns');
            try {
                this.syncGroup(groupName, false);
                return {status: 'success', message: 'ran untracked'};
            } catch (e) {
                this._log('error', 'PagerDutySync: sync of "' + groupName + '" failed: ' + e);
                return {status: 'failed', message: String(e && e.message ? e.message : e)};
            }
        }
        var outcome = this._runTracked(row.getUniqueValue(), 'manual');
        if (outcome.status === 'busy') {
            this.markPending(groupName);
            this._log('info', 'PagerDutySync.syncGroupTracked: "' + groupName + '" is already syncing; marked pending so it runs again after');
        }
        return outcome;
    },

    syncAllTracked: function() {
        var names = this._enrolledGroupNames();
        var out = [];
        for (var i = 0; i < names.length; i++) out.push({group: names[i], outcome: this.syncGroupTracked(names[i])});
        return out;
    },

    // Claims the row's lock, runs a LIVE syncGroup() for it inside try/catch, and
    // writes the outcome back. Returns {status: success|failed|skipped|busy, message}.
    _runTracked: function(sysId, trigger) {
        var T = this.SYNC_GROUP_TABLE;
        var now = new GlideDateTime();
        var staleCutoff = new GlideDateTime();
        staleCutoff.addSeconds(-this.STALE_LOCK_SECONDS);

        // Claim: take the lock only if free (or stale), then confirm by token that we, not a
        // concurrent run, were the last writer. Not a true atomic compare-and-set (ServiceNow
        // has none), but it narrows a double-claim to a window of a few milliseconds.
        var claim = new GlideRecord(T);
        claim.addEncodedQuery('sys_id=' + sysId + '^u_running_sinceISEMPTY^ORu_running_since<' + staleCutoff.getValue());
        claim.query();
        if (!claim.next()) return {status: 'busy', message: 'another sync of this group is running'};
        var groupName = claim.u_group.name.toString();
        var changeWatermark = claim.getValue('u_last_change') || '';
        var token = gs.generateGUID();
        claim.setValue('u_running_since', now.getValue());
        claim.setValue('u_claim_token', token);
        claim.setValue('u_last_attempt', now.getValue());
        claim.update();
        var verify = new GlideRecord(T);
        verify.get(sysId);
        if (verify.getValue('u_claim_token') !== token) return {status: 'busy', message: 'lost the claim race'};

        var status = 'success', message = '';
        try {
            var collected = this.syncGroup(groupName, false);
            if (collected === null) {
                status = 'skipped'; message = 'not enrolled';
            } else if (collected.skipped) {
                status = 'skipped'; message = collected.skipped;
            } else {
                message = collected.schedules.length + ' schedule action(s), ' + collected.escalation_policies.length +
                    ' escalation policy action(s), ' + collected.overrides.length + ' coverage override(s) [' + trigger + ']';
            }
        } catch (e) {
            status = 'failed';
            message = String(e && e.message ? e.message : e);
            this._log('error', 'PagerDutySync: sync of "' + groupName + '" failed: ' + message);
        }

        var fin = new GlideRecord(T);
        fin.get(sysId);
        var doneAt = new GlideDateTime();
        fin.setValue('u_running_since', '');
        fin.setValue('u_claim_token', '');
        fin.setValue('u_last_result', status);
        fin.setValue('u_last_message', String(message).substring(0, 4000));
        // Did anything change while we were syncing? Then those edits are not in this sync.
        var lastChange = fin.getValue('u_last_change') || '';
        var changedDuring = lastChange && (!changeWatermark || String(lastChange) > String(changeWatermark));
        if (status === 'failed') {
            var failures = (parseInt(fin.getValue('u_consecutive_failures'), 10) || 0) + 1;
            var backoff = this.RETRY_BACKOFF_MINUTES[Math.min(failures, this.RETRY_BACKOFF_MINUTES.length) - 1];
            var retryAt = new GlideDateTime();
            retryAt.addSeconds(backoff * 60);
            fin.setValue('u_consecutive_failures', failures);
            fin.setValue('u_retry_after', retryAt.getValue());
            if (!fin.getValue('u_pending_since')) fin.setValue('u_pending_since', doneAt.getValue()); // keep it queued for the retry
        } else {
            if (status === 'success') {
                fin.setValue('u_last_success', doneAt.getValue());
                fin.setValue('u_consecutive_failures', 0);
            }
            fin.setValue('u_retry_after', '');
            fin.setValue('u_pending_since', changedDuring ? lastChange : '');
        }
        fin.update();
        return {status: status, message: message};
    },

    _syncOneGroup: function(groupName, asOf, dryRun, collected) {
        var previousGroup = this._logGroup;
        this._logGroup = groupName;
        try {
            this._syncOneGroupBody(groupName, asOf, dryRun, collected);
        } finally {
            this._logGroup = previousGroup;
        }
    },

    _syncOneGroupBody: function(groupName, asOf, dryRun, collected) {
        var snow = this._loadSnowData(groupName);
        var expiredRotaIds = {};
        var coverageWindows = this._loadCoverageWindows(snow, asOf, expiredRotaIds);
        this._dropExpiredRotas(snow, expiredRotaIds);
        this._dropEmptyRosters(snow, asOf, groupName);
        if (snow.rotasForGroup().length === 0) {
            this._logEvent('warn', 'group_skipped', {group: groupName, reason: 'no_rota_with_current_coverage'},
                'every rota was never loaded, has expired or has no staffed roster; PagerDuty objects left untouched');
            collected.skipped = 'no rota with current coverage; PagerDuty objects left untouched';
            return;
        }
        this._rosterOverrides = this._loadRosterOverrides(groupName, snow, asOf);
        this._eventRosters = {};
        this._appliedOverrideRosters = {};
        var classification = this._classifyGroup(groupName, snow, coverageWindows);
        this._logEvent('info', 'classified', {group: groupName, shape: classification.shape, reason: classification.reason || ''});

        if (classification.shape === 'single_region') {
            this._buildSingleRegionEscalationPolicies(groupName, snow, asOf, dryRun, collected);
        } else if (classification.shape === 'follow_the_sun') {
            this._buildFollowTheSunEscalationPolicy(groupName, snow, coverageWindows, asOf, dryRun, collected);
        } else {
            this._buildBestEffortEscalationPolicy(groupName, snow, coverageWindows, asOf, dryRun, collected);
        }
        this._warnUnappliedOverrides(groupName, snow);
    },

    // Ignores every roster that has no member in force at asOf, and any rota left with no roster
    // at all, so the rest of the sync never sees them: they don't count towards classification,
    // don't become escalation levels and don't get a fallback-user event. A level that only some
    // regions staff is built from those regions' rosters; the others simply aren't on call at those
    // hours (PagerDuty then falls through that level).
    _dropEmptyRosters: function(snow, asOf, groupName) {
        for (var rotaId in snow.rosterByRotaSysId) {
            if (!snow.rosterByRotaSysId.hasOwnProperty(rotaId)) continue;
            var rota = snow.rotaBySysId[rotaId];
            var kept = [];
            var rosters = snow.rosterByRotaSysId[rotaId];
            for (var i = 0; i < rosters.length; i++) {
                if (this._anyRosterHasActiveMembers([rosters[i]], snow, asOf)) {
                    kept.push(rosters[i]);
                } else {
                    this._logEvent('warn', 'roster_ignored', {group: groupName, rota: rota ? rota.name : '', roster: rosters[i].name,
                        order: rosters[i].order, reason: 'no_active_members'});
                    delete snow.rosterBySysId[rosters[i].sys_id];
                }
            }
            snow.rosterByRotaSysId[rotaId] = kept;
            if (kept.length === 0 && rota) {
                this._logEvent('warn', 'rota_ignored', {group: groupName, rota: rota.name, reason: 'no_staffed_roster'});
                delete snow.rotaBySysId[rotaId];
                delete snow.rosterByRotaSysId[rotaId];
            }
        }
    },

    _loadSnowData: function(groupName) {
        var rotaBySysId = {};
        var rotaGr = new GlideRecord('cmn_rota');
        rotaGr.addQuery('group.name', groupName);
        // Confirmed live: a rota removed from a group's real on-call config (e.g.
        // Global SQLDBA ADMIN's LATAM/NA regions, replaced by a combined "Americas")
        // was deactivated in ServiceNow rather than hard-deleted -- without this
        // filter it was still loaded here, still treated as "desired," and its
        // PagerDuty rotation/event kept getting recreated forever even though the
        // group's real current data no longer includes it.
        rotaGr.addActiveQuery();
        rotaGr.query();
        while (rotaGr.next()) {
            rotaBySysId[rotaGr.getUniqueValue()] = {
                sys_id: rotaGr.getUniqueValue(),
                name: rotaGr.getValue('name'),
                group: groupName,
                schedule_sys_id: rotaGr.schedule.toString(),
                schedule_time_zone: rotaGr.schedule.time_zone ? rotaGr.schedule.time_zone.toString() : '',
                catch_all: rotaGr.getValue('catch_all') || '',
                catch_all_wait_time: rotaGr.getValue('catch_all_wait_time') || '',
                catch_all_member_email: rotaGr.catch_all_member.email ? rotaGr.catch_all_member.email.toString() : '',
                use_custom_escalation: this._isTrueBooleanValue(rotaGr.getValue('use_custom_escalation')),
                group_manager_email: rotaGr.group.manager.email ? rotaGr.group.manager.email.toString() : ''
            };
        }

        var rosterBySysId = {};
        var rosterByRotaSysId = {};
        var rosterGr = new GlideRecord('cmn_rota_roster');
        rosterGr.addQuery('rota.group.name', groupName);
        rosterGr.addActiveQuery(); // same reasoning as cmn_rota above; no-ops harmlessly if this table has no active field
        rosterGr.query();
        while (rosterGr.next()) {
            var rotaSysId = rosterGr.rota.toString();
            if (!rotaBySysId.hasOwnProperty(rotaSysId)) continue; // defensive; shouldn't happen given the query above
            var rosterRow = {
                sys_id: rosterGr.getUniqueValue(),
                name: rosterGr.getValue('name'),
                order: rosterGr.getValue('order'),
                time_before_escalation: rosterGr.getValue('time_before_escalation'),
                rotation_interval_count: rosterGr.getValue('rotation_interval_count'),
                rotation_interval_type: rosterGr.getValue('rotation_interval_type'),
                rotation_start_date: rosterGr.getValue('rotation_start_date'),
                // "Day of week for rotation" on the roster form -- the weekday ServiceNow
                // actually hands off on when set (see _rotationAlignment). Blank means
                // "use the weekday of rotation_start_date".
                dow_for_rotate: rosterGr.getValue('dow_for_rotate') || '',
                rotation_start_time: rosterGr.getValue('rotation_start_time'),
                rota_sys_id: rotaSysId
            };
            rosterBySysId[rosterRow.sys_id] = rosterRow;
            rosterByRotaSysId[rotaSysId] = rosterByRotaSysId[rotaSysId] || [];
            rosterByRotaSysId[rotaSysId].push(rosterRow);
        }

        var membersByRosterSysId = {};
        var memberGr = new GlideRecord('cmn_rota_member');
        memberGr.addQuery('roster.rota.group.name', groupName);
        memberGr.query();
        while (memberGr.next()) {
            var rosterSysId = memberGr.roster.toString();
            if (!rosterBySysId.hasOwnProperty(rosterSysId)) continue;
            var memberRow = {
                sys_id: memberGr.getUniqueValue(),
                order: memberGr.getValue('order'),
                from: memberGr.getValue('from'),
                to: memberGr.getValue('to'),
                member_email: memberGr.member.email ? memberGr.member.email.toString() : '',
                // The underlying sys_user's own sys_id -- matched against
                // OCRotationV2.getSpans()'s own user_id to find who it says is
                // really on call. See _groundTruthMemberIndex.
                member_sys_id: memberGr.getValue('member') || ''
            };
            membersByRosterSysId[rosterSysId] = membersByRosterSysId[rosterSysId] || [];
            membersByRosterSysId[rosterSysId].push(memberRow);
        }

        return {
            rotaBySysId: rotaBySysId,
            rosterBySysId: rosterBySysId,
            rosterByRotaSysId: rosterByRotaSysId,
            membersByRosterSysId: membersByRosterSysId,
            rotasForGroup: function() {
                var out = [];
                for (var sid in rotaBySysId) { if (rotaBySysId.hasOwnProperty(sid)) out.push(rotaBySysId[sid]); }
                return out;
            },
            rostersForGroup: function() {
                var out = [];
                for (var sid in rosterBySysId) { if (rosterBySysId.hasOwnProperty(sid)) out.push(rosterBySysId[sid]); }
                return out;
            }
        };
    },

    // ------------------------------------------------------------------------------
    // ROLE / REGION NAME HELPERS
    // ------------------------------------------------------------------------------

    // Cosmetic only
    _canonicalizeRole: function(rawName) {
        rawName = (rawName || '').replace(/^\s+|\s+$/g, '');
        if (this.ROLE_CANONICALIZATION.hasOwnProperty(rawName)) {
            return this.ROLE_CANONICALIZATION[rawName];
        }
        var normalized = rawName.replace(/\s+/g, ' ');
        gs.debug('unrecognized roster role name "' + rawName + '"; using it as-is ("' + normalized + '")');
        return normalized;
    },

    // Whether a roster level should target a single fixed user rather than a full
    // rotating PagerDuty schedule -- determined from actual membership data instead
    // of matching the roster's name against a hardcoded list of manager/lead labels.
    // There's no out-of-box "no rotation" value on cmn_rota_roster.rotation_interval_
    // type to key off instead (confirmed against public ServiceNow community docs -
    // only Daily/Weekly exist out of the box, though a custom choice is possible on
    // any given instance and worth a quick check). The real test used here: has this
    // roster ever had two members concurrently active? If not, it's functionally a
    // single-incumbent role even if the named individual has changed over time -
    // PagerDuty only needs a rotating multi-person schedule when more than one person
    // has actually shared the responsibility at the same time.
    _isSingleIncumbent: function(memberRows) {
        var rows = [];
        for (var i = 0; i < memberRows.length; i++) {
            rows.push(memberRows[i]);
        }
        for (var a = 0; a < rows.length; a++) {
            for (var b = a + 1; b < rows.length; b++) {
                if (this._memberRangesOverlap(rows[a], rows[b])) return false;
            }
        }
        return true;
    },

    // Two member date ranges overlap unless one provably ends before the other
    // starts; a blank from/to is treated as open-ended (unbounded).
    _memberRangesOverlap: function(rowA, rowB) {
        var aTo = rowA.to ? new GlideDateTime(rowA.to + ' 00:00:00') : null;
        var bFrom = rowB.from ? new GlideDateTime(rowB.from + ' 00:00:00') : null;
        if (aTo && bFrom && aTo.compareTo(bFrom) < 0) return false;
        var bTo = rowB.to ? new GlideDateTime(rowB.to + ' 00:00:00') : null;
        var aFrom = rowA.from ? new GlideDateTime(rowA.from + ' 00:00:00') : null;
        if (bTo && aFrom && bTo.compareTo(aFrom) < 0) return false;
        return true;
    },

    // ServiceNow stores a Java TimeZone ID; PagerDuty accepts only its own fixed list (the keys of
    // STANDARD_UTC_OFFSET_SECONDS). Exact equivalents are mapped silently; a zone PagerDuty has no
    // equivalent for gets the nearest one and a warning (once per zone per run), since its DST or offset
    // will be off in PagerDuty.
    _canonicalizeTimeZone: function(tzName) {
        if (!tzName) return tzName;
        if (this.STANDARD_UTC_OFFSET_SECONDS.hasOwnProperty(tzName)) return tzName;
        if (this.TZ_CANONICAL_ALIASES.hasOwnProperty(tzName)) return this.TZ_CANONICAL_ALIASES[tzName];
        if (!this._tzWarned) this._tzWarned = {};
        if (this.TZ_APPROXIMATE_ALIASES.hasOwnProperty(tzName)) {
            var approx = this.TZ_APPROXIMATE_ALIASES[tzName];
            if (!this._tzWarned[tzName]) {
                this._tzWarned[tzName] = true;
                this._log('warn', 'event=time_zone_approximated servicenow_tz="' + tzName + '" pagerduty_tz="' + approx +
                    '" reason=no_exact_pagerduty_equivalent (offset or DST dates differ; on-call times can be off in PagerDuty)');
            }
            return approx;
        }
        if (!this._tzWarned[tzName]) {
            this._tzWarned[tzName] = true;
            this._log('warn', 'event=time_zone_unknown servicenow_tz="' + tzName + '" reason=not_in_mapping ' +
                '(sent to PagerDuty unchanged; PagerDuty will likely reject it -- regenerate the tables with tz/BuildTzMapping.java)');
        }
        return tzName;
    },

    // GlideRecord.getValue() on a boolean field returns "1" or "0" (the On-Call Config
    // export, which reads cmn_rota.use_custom_escalation the same way, shows "1"), not
    // "true"/"false". Comparing to 'true' alone made use_custom_escalation always
    // false, so rotas with custom escalation still got a catch-all rule. "true" is
    // accepted too in case a caller hands over a display value.
    _isTrueBooleanValue: function(value) {
        var v = String(value === null || value === undefined ? '' : value).toLowerCase();
        return v === '1' || v === 'true';
    },

    _parseOrder: function(orderStr) {
        return parseInt(String(orderStr).replace(/,/g, ''), 10);
    },

    // cmn_rota_roster.rotation_interval_type is a choice field -- like
    // cmn_schedule_span.repeat_type (see _computeCoverageWindow's NOTE), its real
    // internal values are lowercase ('weekly', 'daily'), not the capitalized
    // 'Weekly' this code originally assumed. Confirmed live: a real roster's
    // rotation_interval_type came back as "daily" and hit the "unhandled ...
    // treating as weekly anyway" fallback -- meaning a roster meant to hand off
    // daily among its members was instead treated as a weekly handoff (7x too
    // slow), AND any 'weekly' roster was silently mismatching the same
    // capitalized-only check and hitting that warning path too (just with the
    // right behavior by coincidence, since the fallback IS "weekly"). Every
    // comparison against this field goes through this helper now.
    _normalizeIntervalType: function(raw) {
        return (raw || '').replace(/^\s+|\s+$/g, '').toLowerCase();
    },

    // ------------------------------------------------------------------------------
    // COVERAGE WINDOWS (from cmn_schedule_span). Reads every span row for a
    // schedule and merges them, instead of assuming exactly one Weekly row exists
    // and falling back to a cross-group majority vote when that assumption didn't
    // hold. Per KB0552555 (ServiceNow Known Error, confirmed for on-call rota
    // behavior specifically): the on-call engine only honors a span's `type` field
    // when it's "Excluded" -- every other type value (including the common blank/
    // --None--, and informational ones like "Time Off") is ignored for coverage
    // purposes and contributes the same way. So "read all the rows" mostly means:
    // union whatever's not Excluded, subtract whatever is. See build_escalation_
    // policies.py's load_coverage_windows() for why this mattered in the CSV/
    // majority-vote version this replaces -- that mechanism is gone now because each
    // rota's coverage is computed correctly on its own, not inferred from siblings.
    //
    // Unchanged from the v2 file -- this whole section is ServiceNow-side parsing,
    // independent of which PagerDuty schedule API consumes the result. window.
    // anchorUtcIso (the earliest include span's real start instant, already UTC) is
    // what this v3 file uses directly as an event's start_time/effective_since --
    // see _buildEvent/_buildAlternatingEvent below.
    // ------------------------------------------------------------------------------

    // Returns {rota_sys_id: {days: [1-7,...], startTimeOfDay: 'HH:MM:SS', durationSeconds: N}}
    _loadCoverageWindows: function(snow, asOf, expiredRotaIds) {
        var ownWindow = {};
        var rotas = snow.rotasForGroup();
        for (var i = 0; i < rotas.length; i++) {
            var rota = rotas[i];
            if (!rota.schedule_sys_id) continue;
            var state = {expiredSpans: 0};
            var window = this._computeCoverageWindow(rota.schedule_sys_id, rota.name, asOf, state);
            if (window) {
                // The zone this rota's own times and weekdays are in. Events built from this window use it, not
                // some other rota's: PagerDuty evaluates an event's recurrence (weekdays and daylight saving) in the
                // event's own time_zone.
                window.tz = this._canonicalizeTimeZone(rota.schedule_time_zone);
                ownWindow[rota.sys_id] = window;
            } else if (state.expiredSpans > 0 && expiredRotaIds) {
                expiredRotaIds[rota.sys_id] = true;
            }
        }
        return ownWindow;
    },

    // A rota whose ONLY usable recurring spans all have a repeat_until in the past
    // has ended -- that's how ServiceNow admins retire a rotation without
    // deactivating the rota/roster (both stay active=true). It's removed from this
    // sync entirely, rather than left to fall through to _defaultAlwaysOnWindow's
    // 24/7-every-day default like a rota that simply has no window configured.
    // The always-on fallback was the original behavior of the repeat_until fix and
    // was confirmed live to be wrong for this case, twice over: the ended
    // regions kept paging around the clock, AND having no window flipped the whole
    // group to needs_review (_classifyGroup), which renamed its escalation policy
    // and schedules and forked a duplicate set in PagerDuty. Dropping the rota
    // here (before classification) avoids both; any PagerDuty rotation it left
    // behind on a schedule found by name is removed by _upsertScheduleV3's
    // "no longer produced by this sync" cleanup.
    _dropExpiredRotas: function(snow, expiredRotaIds) {
        for (var rotaId in expiredRotaIds) {
            if (!expiredRotaIds.hasOwnProperty(rotaId) || !snow.rotaBySysId.hasOwnProperty(rotaId)) continue;
            this._log('info', 'skipping rota "' + snow.rotaBySysId[rotaId].name + '": every recurring span on its schedule has a ' +
                'repeat_until in the past, so it has no current coverage (not falling back to an always-on window)');
            var rosters = snow.rosterByRotaSysId[rotaId] || [];
            for (var i = 0; i < rosters.length; i++) {
                delete snow.membersByRosterSysId[rosters[i].sys_id];
                delete snow.rosterBySysId[rosters[i].sys_id];
            }
            delete snow.rosterByRotaSysId[rotaId];
            delete snow.rotaBySysId[rotaId];
        }
    },

    // Reads and merges every recurring cmn_schedule_span row for one schedule into a
    // single {days, startTimeOfDay, durationSeconds} window, or returns null if
    // there's nothing usable. Only Weekly/Daily repeat_type rows are considered.
    //
    // NOTE on start_date_time/end_date_time: these use an undocumented "Schedule
    // Date/Time" field type whose raw getValue() is NOT the usual GlideDateTime
    // 'yyyy-MM-dd HH:mm:ss' format -- it's compact ISO8601 ('yyyyMMdd'T'HHmmss'Z',
    // e.g. '20251026T010000Z'). Feeding that directly into gs.dateDiff()/
    // GlideDateTime() silently fails to parse it (confirmed: produced a 0 day/second
    // diff for every pair checked, including pairs months apart), which would have
    // made every duration computation here come out <= 0 and every row get skipped --
    // i.e. every coverage window in this whole file would have silently computed as
    // "none," and every group would have misclassified as needs_review. See
    // _parseScheduleDateTime(), used below to normalize before either API touches it.
    _computeCoverageWindow: function(scheduleSysId, rotaLabel, asOf, state) {
        var spanGr = new GlideRecord('cmn_schedule_span');
        spanGr.addQuery('schedule', scheduleSysId);
        // 'weekdays' is a distinct real repeat_type value from 'daily' (confirmed
        // live: Hardware (US)'s span is repeat_type='weekdays' with days_of_week=
        // '1234567', not 'daily') -- it still carries its real day set in
        // days_of_week same as 'weekly' does, so omitting it here doesn't just
        // mis-decode the days, it drops the row from this query entirely. That
        // silently emptied includeWindows for the whole rota, which
        // _loadCoverageWindows' callers then treated as "no coverage window" and
        // replaced with _defaultAlwaysOnWindow's 24/7-every-day default -- turning
        // an 8.5h/day window into round-the-clock coverage.
        //
        // 'weekends'/'weekMWF'/'weekTT' are the same shape as 'weekdays' -- real,
        // independently selectable cmn_schedule_span.repeat_type choice-list values
        // ("Every Weekend (Sat, Sun)" / "Every Mon, Wed, Fri" / "Every Tue, Thu"),
        // still carrying their real day set in days_of_week, so they hit the exact
        // same silent-drop failure 'weekdays' did until it's included here too. Not
        // observed on any real on-call rota's schedule in this instance yet (only
        // 'daily'/'weekly'/'weekdays' are, as of this writing) -- added proactively
        // since 'weekends' in particular is the literal preset ServiceNow's own UI
        // offers for a rota named like Hardware's "Weekend" one, and hitting it once
        // already (silently) is enough reason not to wait for a second occurrence.
        // 'monthly'/'yearly'/'specific' are NOT included -- those aren't a day-of-
        // week shape at all (month/day-of-month or explicit dates), so days_of_week
        // decoding and the weekly-BYDAY RRULE builder below have no representation
        // for them; adding them to this query alone would just let them fall through
        // to _mergeSpanWindows/_rruleForWindow and misbehave differently, not fix
        // anything. See README's "Coverage window repeat types" section.
        spanGr.addQuery('repeat_type', 'IN', 'weekly,daily,weekdays,weekends,weekMWF,weekTT');
        spanGr.query();

        var includeWindows = [];
        var excludeWindows = [];
        var repeatCountsSeen = {};
        var earliestAnchor = null;
        while (spanGr.next()) {
            // repeat_until is a real cmn_schedule_span field (compact YYYYMMDD,
            // '00000000' sentinel for "no end date" -- same convention
            // _isBlankRosterValue/_normalizeRosterDate already handle for
            // rotation_start_date) that was never read here at all before this --
            // confirmed live: a rotation ended by setting repeat_until in the past
            // (rather than deactivating the rota/roster, which stays active=true)
            // kept being read as an ongoing, currently-valid recurring pattern
            // forever. Same day-boundary convention as _activeMemberRows' `to`
            // check below (expires at the START of that day, not through the end
            // of it) for consistency within this file.
            var repeatUntilRaw = spanGr.getValue('repeat_until');
            if (!this._isBlankRosterValue(repeatUntilRaw)) {
                var repeatUntilGdt = new GlideDateTime(this._normalizeRosterDate(repeatUntilRaw) + ' 00:00:00');
                if (repeatUntilGdt.compareTo(asOf) < 0) {
                    this._log('info', '"' + rotaLabel + '": span ' + spanGr.getUniqueValue() + '\'s repeat_until (' +
                        this._normalizeRosterDate(repeatUntilRaw) + ') is in the past; excluding it from this ' +
                        'rota\'s coverage window computation');
                    if (state) state.expiredSpans++;
                    continue;
                }
            }

            var startNormalized = this._parseScheduleDateTime(spanGr.getValue('start_date_time'));
            var endNormalized = this._parseScheduleDateTime(spanGr.getValue('end_date_time'));
            if (!startNormalized || !endNormalized) continue;

            var durationSeconds = this._dateDiffSeconds(startNormalized, endNormalized);
            if (durationSeconds === null || durationSeconds <= 0 || (durationSeconds / 3600) >= this.MAX_RESTRICTED_WINDOW_HOURS) {
                continue;
            }
            var days = (spanGr.getValue('repeat_type') === 'daily')
                ? [1, 2, 3, 4, 5, 6, 7]
                : this._decodeDaysOfWeek(spanGr.getValue('days_of_week'));
            var window = {
                days: days,
                startTimeOfDay: this._timeOfDayFromGlideDateTime(new GlideDateTime(startNormalized)),
                durationSeconds: durationSeconds
            };
            var repeatCount = parseInt(spanGr.getValue('repeat_count'), 10);
            if (isNaN(repeatCount) || repeatCount < 1) repeatCount = 1;
            repeatCountsSeen[repeatCount] = true;

            if ((spanGr.getValue('type') || '').toLowerCase() === 'exclude') {
                excludeWindows.push(window);
            } else {
                includeWindows.push(window);
                if (earliestAnchor === null || startNormalized < earliestAnchor) earliestAnchor = startNormalized;
            }
        }

        if (includeWindows.length === 0) return null;

        var repeatCountValues = [];
        for (var rc in repeatCountsSeen) { if (repeatCountsSeen.hasOwnProperty(rc)) repeatCountValues.push(parseInt(rc, 10)); }
        if (repeatCountValues.length > 1) {
            this._log('warn', '"' + rotaLabel + '" has cmn_schedule_span rows with different repeat_count values (' +
                repeatCountValues.join(', ') + '); using the largest for alternating-cycle detection');
        }
        var repeatCount = repeatCountValues.length ? Math.max.apply(null, repeatCountValues) : 1;

        var result;
        if (includeWindows.length === 1 && excludeWindows.length === 0) {
            result = includeWindows[0]; // common case -- same result as the old single-row logic
        } else {
            result = this._mergeSpanWindows(rotaLabel, includeWindows, excludeWindows);
        }
        if (!result) return null;

        // repeat_count > 1 ("Repeat every N weeks") means this rota is only active
        // every Nth week, not every week -- cyclePhase/anchorUtcIso let
        // _detectAlternatingGroups() recognize two rotas with an identical shape
        // (e.g. Wintel's "1a"/"1b") as alternating partners on disjoint weeks of
        // the same cycle, rather than a same-week conflict. Confirmed against
        // real span rows (Wintel 1a/1b both have repeat_count=2, anchors one week apart)
        // -- see _detectAlternatingGroups.
        result.repeatCount = repeatCount;
        result.cyclePhase = (repeatCount > 1 && earliestAnchor) ? this._weekPhase(earliestAnchor) : null;
        result.anchorUtcIso = earliestAnchor ? (earliestAnchor.replace(' ', 'T') + 'Z') : null;
        return result;
    },

    // Normalizes cmn_schedule_span's compact-ISO8601 date value ('yyyyMMdd'T'HHmmss'Z')
    // to the canonical 'yyyy-MM-dd HH:mm:ss' format GlideDateTime/gs.dateDiff actually
    // understand. See the NOTE above _computeCoverageWindow for why this exists.
    _parseScheduleDateTime: function(raw) {
        var m = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z?$/.exec(raw || '');
        if (!m) {
            this._log('error', 'PagerDutySync: cmn_schedule_span date value "' + raw + '" did not match the expected ' +
                'compact ISO8601 format; treating as unparseable');
            return null;
        }
        return m[1] + '-' + m[2] + '-' + m[3] + ' ' + m[4] + ':' + m[5] + ':' + m[6];
    },

    // gs.dateDiff() is disallowed under function fencing in a scoped app -- confirmed
    // live: "Function dateDiff is not allowed in scope x_pd_integration. Use
    // GlideDateTime.subtract() instead." The suggested GlideDateTime.subtract(
    // otherGdt) replacement turned out NOT to take a second GlideDateTime the way
    // gs.dateDiff() does -- confirmed live, it threw "Cannot convert <date string> to
    // java.lang.Long," meaning that overload expects something duration/Long-shaped,
    // not another GlideDateTime, and Rhino tried (and failed) to coerce one into that.
    // This instead uses GlideDateTime.getNumericValue() (epoch milliseconds as a
    // plain JS number, no interop overload ambiguity) on each side and subtracts
    // directly -- date2 minus date1, in seconds, matching gs.dateDiff(date1Str,
    // date2Str, true)'s exact semantics everywhere it was used in this file.
    _dateDiffSeconds: function(date1Str, date2Str) {
        var gdt1 = new GlideDateTime(date1Str);
        var gdt2 = new GlideDateTime(date2Str);
        return (gdt2.getNumericValue() - gdt1.getNumericValue()) / 1000;
    },

    // Integer week index of a normalized 'yyyy-MM-dd HH:mm:ss' instant relative to
    // an arbitrary fixed reference. Only meaningful as a DIFFERENCE between two
    // calls (mod a shared repeat_count) -- used to tell whether two rotas' anchors
    // fall on the same or a different week of an N-week repeat cycle.
    _weekPhase: function(normalizedDateTime) {
        var REFERENCE = '2001-01-01 00:00:00';
        var seconds = this._dateDiffSeconds(REFERENCE, normalizedDateTime);
        return Math.floor(seconds / (7 * 24 * 3600));
    },

    // Merges multiple coverage-contributing spans and subtracts any Excluded spans,
    // per day of week, using real interval union/subtraction. Only returns a result
    // if it collapses to ONE time-of-day window shared by every covered day -- that's
    // the only shape this file's RRULE-per-day-shape approach can represent (same
    // constraint the v2 file's restrictions had). A genuinely more complex shape
    // (different hours on different days, or a gap left by an exclusion) isn't
    // something to guess through -- it logs why and returns null, same "no usable
    // window" fallback as before, just with a clearer reason attached.
    _mergeSpanWindows: function(rotaLabel, includeWindows, excludeWindows) {
        var includeIntervalsByDay = {};
        var excludeIntervalsByDay = {};
        for (var i = 0; i < includeWindows.length; i++) {
            this._addIntervalPerDay(includeIntervalsByDay, includeWindows[i]);
        }
        for (var e = 0; e < excludeWindows.length; e++) {
            this._addIntervalPerDay(excludeIntervalsByDay, excludeWindows[e]);
        }

        var resultDays = [];
        var commonStart = null, commonDuration = null;
        for (var day = 1; day <= 7; day++) {
            var merged = this._mergeIntervals(includeIntervalsByDay[day] || []);
            if (excludeIntervalsByDay[day]) {
                merged = this._subtractIntervals(merged, this._mergeIntervals(excludeIntervalsByDay[day]));
            }
            if (merged.length === 0) continue;
            if (merged.length > 1) {
                this._log('warn', '"' + rotaLabel + '" has a non-contiguous coverage window on day ' + day + ' after ' +
                    'merging cmn_schedule_span rows; this shape can\'t be represented as a single RRULE-based ' +
                    'event -- skipping, treat as needs review');
                return null;
            }
            var start = merged[0][0], duration = merged[0][1] - merged[0][0];
            if (commonStart === null) {
                commonStart = start;
                commonDuration = duration;
            } else if (start !== commonStart || duration !== commonDuration) {
                this._log('warn', '"' + rotaLabel + '" has a different time-of-day coverage window on different days ' +
                    'after merging cmn_schedule_span rows; this shape can\'t be represented as a single ' +
                    'RRULE-based event -- skipping, treat as needs review');
                return null;
            }
            resultDays.push(day);
        }
        if (resultDays.length === 0) return null;
        return {
            days: resultDays,
            startTimeOfDay: this._secondsToTimeOfDay(commonStart),
            durationSeconds: commonDuration
        };
    },

    _addIntervalPerDay: function(intervalsByDay, window) {
        var startSec = this._timeOfDayToSeconds(window.startTimeOfDay);
        var endSec = startSec + window.durationSeconds;
        for (var d = 0; d < window.days.length; d++) {
            var day = window.days[d];
            intervalsByDay[day] = intervalsByDay[day] || [];
            intervalsByDay[day].push([startSec, endSec]);
        }
    },

    // Standard interval union: sorts by start, merges overlapping/touching pairs.
    _mergeIntervals: function(intervals) {
        if (intervals.length === 0) return [];
        var sorted = intervals.slice().sort(function(a, b) { return a[0] - b[0]; });
        var merged = [sorted[0].slice()];
        for (var i = 1; i < sorted.length; i++) {
            var last = merged[merged.length - 1];
            if (sorted[i][0] <= last[1]) {
                last[1] = Math.max(last[1], sorted[i][1]);
            } else {
                merged.push(sorted[i].slice());
            }
        }
        return merged;
    },

    // Standard interval subtraction: removes each subtractor from every interval,
    // splitting an interval in two if the subtractor falls in the middle of it.
    _subtractIntervals: function(intervals, subtractors) {
        var result = intervals;
        for (var s = 0; s < subtractors.length; s++) {
            var sub = subtractors[s];
            var next = [];
            for (var i = 0; i < result.length; i++) {
                var cur = result[i];
                if (sub[1] <= cur[0] || sub[0] >= cur[1]) {
                    next.push(cur);
                    continue;
                }
                if (sub[0] > cur[0]) next.push([cur[0], Math.min(sub[0], cur[1])]);
                if (sub[1] < cur[1]) next.push([Math.max(sub[1], cur[0]), cur[1]]);
            }
            result = next;
        }
        return result;
    },

    _timeOfDayToSeconds: function(hhmmss) {
        var parts = hhmmss.split(':');
        return (parseInt(parts[0], 10) * 3600) + (parseInt(parts[1], 10) * 60) + parseInt(parts[2], 10);
    },

    _secondsToTimeOfDay: function(seconds) {
        var h = Math.floor(seconds / 3600);
        var m = Math.floor((seconds % 3600) / 60);
        var s = seconds % 60;
        var pad = function(n) { return (n < 10 ? '0' : '') + n; };
        return pad(h) + ':' + pad(m) + ':' + pad(s);
    },

    _decodeDaysOfWeek: function(digits) {
        var days = [];
        digits = digits || '';
        for (var i = 0; i < digits.length; i++) {
            var d = parseInt(digits.charAt(i), 10);
            if (!isNaN(d)) days.push(d);
        }
        days.sort(function(a, b) { return a - b; });
        return days;
    },

    _daysAreEveryDay: function(days) {
        if (days.length !== 7) return false;
        for (var i = 1; i <= 7; i++) {
            if (days.indexOf(i) === -1) return false;
        }
        return true;
    },

    _timeOfDayFromGlideDateTime: function(gdt) {
        // getValue() on a GlideDateTime returns 'yyyy-MM-dd HH:mm:ss' (instance/UTC
        // internal format); take just the time portion.
        var value = gdt.getValue();
        var parts = value.split(' ');
        return parts.length > 1 ? parts[1] : '00:00:00';
    },

    // v2 could represent "no restriction" by simply omitting .restrictions from a
    // layer (always active). v3 has no such concept -- every event needs a real
    // start_time anchor -- so this fallback anchors to today's midnight IN THE
    // SCHEDULE'S OWN ZONE (via the same GlideScheduleDateTime mechanism
    // _localizedIso uses) and covers every day, all day (RRULE:FREQ=DAILY, no
    // BYDAY needed).
    //
    // An earlier version of this anchored to midnight UTC instead, regardless of
    // tzName -- confirmed live on a real sync: a schedule in America/New_York
    // (EDT, UTC-4) got its daily handoffs at 8:00 PM local, since 00:00 UTC is
    // 20:00 EDT the PREVIOUS day. The window's specific anchor time doesn't affect
    // 24/7 coverage itself (it's always-on regardless), but it does set where the
    // daily occurrence boundary -- and so the handoff moment -- falls.
    // Always-on (00:00-23:59 every day) window used when there's no
    // cmn_schedule_span coverage window to compute from -- single_region groups
    // (nothing to restrict WHEN coverage applies) and the needs_review/best-effort
    // fallback paths. window.anchorUtcIso feeds two different things downstream:
    // the event's start_time/end_time (cosmetic for a FREQ=DAILY rule, since every
    // day matches regardless of which specific date is used as the reference
    // occurrence) and, via _rotationPhaseAnchorIso's fallback, effective_since when
    // the roster's own rotation_start_date/rotation_start_time are blank (confirmed
    // happens on real data). That second use is NOT cosmetic -- it's what
    // determines which day of the week the shifts_per_member handoff boundary
    // falls on.
    //
    // Originally anchored to "now" (today's midnight) -- confirmed live this was
    // wrong: a live sync run on a Tuesday produced Tuesday handoffs in PagerDuty
    // for CHB MAINFRAME SUPPORT's Primary/Secondary rotation, while that group's
    // own real ServiceNow on-call calendar showed a steady weekly Friday handoff.
    // Since "now" is whatever day the sync happens to run, every re-sync would
    // silently move the handoff day again. Prefers the earliest
    // cmn_rota_member.from date across this roster's members instead -- real data
    // about when the rotation's members actually started, stable across re-syncs
    // -- falling back to FIXED_FALLBACK_ANCHOR_ISO (never "now") only if no member
    // has a usable from date either.
    _defaultAlwaysOnWindow: function(tzName, memberRows) {
        var anchorUtcIso = this._earliestMemberFromAnchorIso(memberRows || [], tzName);
        if (!anchorUtcIso) {
            this._log('warn', 'PagerDutySync: no cmn_rota_member.from date available to anchor an always-on rotation\'s ' +
                'handoff day; using a fixed fallback anchor instead of "now" so it at least stays stable across ' +
                'syncs -- which day of the week handoffs land on is not derived from real ServiceNow data here');
            anchorUtcIso = this.FIXED_FALLBACK_ANCHOR_ISO;
        }
        return {
            days: [1, 2, 3, 4, 5, 6, 7],
            startTimeOfDay: '00:00:00',
            durationSeconds: 86400,
            repeatCount: 1,
            cyclePhase: null,
            anchorUtcIso: anchorUtcIso
        };
    },

    // Earliest cmn_rota_member.from across all of a roster's members (active or
    // not -- even a not-yet-started or already-ended member's from is real
    // ServiceNow data about the rotation's real cadence, a better signal than
    // "now"), localized the same way rotation_start_date/rotation_start_time are.
    // Returns null if no member row has a usable from value at all.
    _earliestMemberFromAnchorIso: function(memberRows, tzName) {
        var earliest = null;
        for (var i = 0; i < memberRows.length; i++) {
            var from = memberRows[i].from;
            if (!from) continue;
            if (earliest === null || from < earliest) earliest = from;
        }
        return earliest ? this._localizedIso(earliest, '00:00:00', tzName) : null;
    },

    // ------------------------------------------------------------------------------
    // RRULE / SHIFT-TIMING HELPERS (v3-specific)
    // ------------------------------------------------------------------------------

    // FREQ=DAILY for a 24/7 window (no BYDAY needed -- every day matches); otherwise
    // FREQ=WEEKLY with an explicit BYDAY list built from window.days via
    // RRULE_DAY_CODES. INTERVAL is deliberately not used here even for alternating
    // groups -- see _buildAlternatingEvent, which expresses the alternation through
    // assignment_strategy/shifts_per_member instead, since that's demonstrated in
    // the OpenAPI spec's own examples and doesn't depend on how PagerDuty's RRULE
    // parser handles INTERVAL (untested).
    _rruleForWindow: function(window) {
        if (this._daysAreEveryDay(window.days)) {
            return 'RRULE:FREQ=DAILY';
        }
        var codes = [];
        for (var i = 0; i < window.days.length; i++) {
            codes.push(this.RRULE_DAY_CODES[window.days[i] - 1]);
        }
        return 'RRULE:FREQ=WEEKLY;BYDAY=' + codes.join(',');
    },

    // How many consecutive RRULE-generated occurrences one member covers before the
    // assignment strategy hands off to the next -- confirmed from the OpenAPI spec:
    // "Number of consecutive shift occurrences each member covers before the next
    // member takes over," with an explicit note that for FREQ=WEEKLY this must be
    // evenly divisible by the BYDAY day count. One full intervalCount-week rotation
    // period = intervalCount * (occurrences generated per week) -- 7 for FREQ=DAILY,
    // window.days.length for FREQ=WEEKLY.
    // intervalType 'daily' (cmn_rota_roster.rotation_interval_type, see
    // _normalizeIntervalType): N days = N discrete occurrences, 1:1, regardless of
    // how many of those occurrences fall in a calendar week. Anything else (the
    // 'weekly' default, and _buildAlternatingEvent's fixed one-side-per-week
    // cadence): N weeks = N * however many occurrences one week's worth of this
    // shape produces.
    _shiftsPerMember: function(window, intervalType, intervalCount) {
        var count = Math.max(1, intervalCount || 1);
        if (intervalType === 'daily') return count;
        var occurrencesPerWeek = this._daysAreEveryDay(window.days) ? 7 : window.days.length;
        return count * occurrencesPerWeek;
    },

    _zonedDateTime: function(isoUtc, tzName) {
        return {date_time: isoUtc, time_zone: tzName};
    },

    // Adds `seconds` to a UTC ISO8601 instant ('yyyy-MM-ddTHH:mm:ssZ'), returning the
    // same format. GlideDateTime's plain constructor accepts the internal
    // 'yyyy-MM-dd HH:mm:ss' form directly as UTC (already relied on elsewhere in this
    // file, e.g. _computeCoverageWindow's `new GlideDateTime(startNormalized)`), so
    // this doesn't need the session-timezone dance _localizedIso uses below.
    _addSecondsToUtcIso: function(isoUtc, seconds) {
        var normalized = isoUtc.replace('T', ' ').replace(/Z$/, '');
        var gdt = new GlideDateTime(normalized);
        gdt.addSeconds(seconds);
        return gdt.getValue().replace(' ', 'T') + 'Z';
    },

    // ------------------------------------------------------------------------------
    // SHAPE CLASSIFICATION
    // ------------------------------------------------------------------------------

    // A rota whose only roster is named like an escalation contact ("Escalation only CAL"). Used by
    // classification and by the best-effort builder, so both agree on what an escalation-only tier is.
    _isEscalationOnlyRoster: function(rosterRow, rosterCountOnRota) {
        return !!rosterRow && rosterCountOnRota === 1 && /escalation/i.test(rosterRow.name);
    },

    _classifyGroup: function(groupName, snow, coverageWindows) {
        var rotas = snow.rotasForGroup();
        if (rotas.length < 2) {
            return {shape: 'single_region'};
        }

        var rosterCountsByRota = {};
        for (var i = 0; i < rotas.length; i++) {
            var rota = rotas[i];
            rosterCountsByRota[rota.sys_id] = (snow.rosterByRotaSysId[rota.sys_id] || []).length;
        }
        var counts = [];
        for (var sid in rosterCountsByRota) { if (rosterCountsByRota.hasOwnProperty(sid)) counts.push(rosterCountsByRota[sid]); }
        var allSame = true, anyZero = false;
        for (var c = 0; c < counts.length; c++) {
            if (counts[c] === 0) anyZero = true;
            if (counts[c] !== counts[0]) allSame = false;
        }
        if (anyZero) {
            return {shape: 'needs_review', reason: 'a region has no usable roster'};
        }
        if (!allSame) {
            // Rotas with different numbers of levels are fine when they are all regions of the same
            // tiers (a region that doesn't staff a level just has a gap there). They are not when a
            // rota is an "escalation only" tier (a single roster named like an escalation contact):
            // that is a later step, not another region of the first level.
            var escalationOnly = [];
            for (var eo = 0; eo < rotas.length; eo++) {
                var onlyRosters = snow.rosterByRotaSysId[rotas[eo].sys_id] || [];
                if (this._isEscalationOnlyRoster(onlyRosters[0], onlyRosters.length)) escalationOnly.push(rotas[eo].name);
            }
            if (escalationOnly.length > 0) {
                return {shape: 'needs_review', reason: 'regions do not all have the same number of escalation levels, and ' +
                    'these rotas look like an escalation-only tier: ' + escalationOnly.join(', ')};
            }
        }

        var missing = [];
        for (var j = 0; j < rotas.length; j++) {
            if (!coverageWindows.hasOwnProperty(rotas[j].sys_id)) missing.push(rotas[j].name);
        }
        if (missing.length > 0) {
            return {shape: 'needs_review', reason: 'consistent escalation levels, but no usable coverage window for: ' + missing.join(', ')};
        }
        return {shape: 'follow_the_sun'};
    },

    // ------------------------------------------------------------------------------
    // MEMBER RESOLUTION
    // ------------------------------------------------------------------------------

    _resolveUser: function(email, emailToId, context) {
        email = (email || '').replace(/^\s+|\s+$/g, '').toLowerCase();
        if (email && emailToId.hasOwnProperty(email)) {
            return {id: emailToId[email], matched: true};
        }
        if (context) this._noteFallback(email ? 'no_pagerduty_user_with_this_email' : 'member_has_no_email', context, email);
        return {id: this.FALLBACK_USER_ID, matched: false};
    },

    _activeMemberRows: function(memberRows, asOf) {
        var active = [];
        var droppedFuture = 0;
        for (var i = 0; i < memberRows.length; i++) {
            var row = memberRows[i];
            if (row.to) {
                var toGdt = new GlideDateTime(row.to + ' 00:00:00');
                if (toGdt.compareTo(asOf) < 0) continue;
            }
            if (row.from) {
                var fromGdt = new GlideDateTime(row.from + ' 00:00:00');
                if (fromGdt.compareTo(asOf) > 0) { droppedFuture++; continue; }
            }
            // No upper bound on `order`: Chubb's rosters add each later generation of members
            // 1000 higher (1,2,3 ... then 1001,1002 ... with from/to dates that don't overlap),
            // and those are real people. Only from/to decide who is active; `order` just sorts.
            active.push(row);
        }
        if (droppedFuture) this._log('info', '  note: dropped ' + droppedFuture + ' member row(s) not yet started');
        var self = this;
        active.sort(function(a, b) { return self._parseOrder(a.order) - self._parseOrder(b.order); });
        return active;
    },

    // True if at least one of these roster rows has a member in force at asOf (see
    // _activeMemberRows: not ended and already started).
    // A level whose rosters are ALL empty gets no escalation rule: _isSingleIncumbent
    // treats zero members as "single incumbent" and _pickDirectUser then returns the
    // fallback user, which put an always-on fallback-user rule into a real policy
    // (an empty "Quinary" roster on one region of Global SQLDBA ADMIN did exactly that).
    _anyRosterHasActiveMembers: function(rosterRows, snow, asOf) {
        for (var i = 0; i < rosterRows.length; i++) {
            var memberRows = snow.membersByRosterSysId[rosterRows[i].sys_id] || [];
            if (this._activeMemberRows(memberRows, asOf).length > 0) return true;
        }
        return false;
    },

    _describeRosters: function(rosterRows, snow) {
        var out = [];
        for (var i = 0; i < rosterRows.length; i++) {
            var rota = snow.rotaBySysId[rosterRows[i].rota_sys_id];
            out.push((rota ? rota.name + ' / ' : '') + rosterRows[i].name);
        }
        return out.join(', ');
    },

    _pickDirectUser: function(memberRows, asOf, emailToId, context) {
        var active = this._activeMemberRows(memberRows, asOf);
        if (active.length === 0) {
            this._noteFallback('no_active_members', context || 'single-person level', '');
            return this.FALLBACK_USER_ID;
        }
        if (active.length > 1) {
            this._log('warn', 'single-incumbent role has ' + active.length + ' active members; using the lowest rotation-order one');
        }
        return this._resolveUser(active[0].member_email, emailToId, context || 'single-person level').id;
    },

    // ------------------------------------------------------------------------------
    // EVENT BUILDERS (v3) -- replace the v2 file's schedule-layer builders. A v3
    // "event" is the analog of a v2 "layer": one roster row's rotation, scoped to one
    // coverage window. Where the v2 file wrote {days, startTimeOfDay, duration} into
    // a `restrictions` array evaluated fresh every week, this file writes it into an
    // RFC 5545 `recurrence` rule anchored at the window's real first occurrence
    // (window.anchorUtcIso) -- see ASSUMPTION 1 in the file header for the one real
    // open question in this translation.
    // ------------------------------------------------------------------------------

    // One roster row -> one event, with its own members rotating among themselves
    // (rotating_member_assignment_strategy). Mirrors the v2 file's
    // _buildScheduleLayer, translated to the event/assignment_strategy shape.
    _buildEvent: function(rosterRow, rotaRow, memberRows, window, asOf, emailToId, tzName) {
        var intervalType = this._normalizeIntervalType(rosterRow.rotation_interval_type);
        var intervalCount = parseInt(rosterRow.rotation_interval_count, 10);
        if (isNaN(intervalCount) || intervalCount < 1) intervalCount = 1;
        if (intervalType !== 'daily' && intervalType !== 'weekly') {
            this._log('warn', 'unrecognized rotation_interval_type "' + rosterRow.rotation_interval_type + '" on roster ' +
                rosterRow.sys_id + '; treating as weekly anyway');
            intervalType = 'weekly';
        }

        // rotation_start_date/rotation_start_time is sent as effective_since below,
        // but that field does NOT control which member PagerDuty shows as current
        // -- see the "ROTATION PHASE ALIGNMENT" section above _rotationMemberOffset
        // for why, and how the members array gets rotated instead to actually
        // apply it. _rotationPhaseAnchorIso's own fallback (blank
        // rotation_start_date/time) still governs effective_since here, same as
        // always -- _rotationMemberOffset separately falls back to "no rotation"
        // in that same case, so the two stay consistent with each other.
        var effectiveSince = this._rotationPhaseAnchorIso(rosterRow, tzName, window.anchorUtcIso);

        var active = this._activeMemberRows(memberRows, asOf);
        var members = [];
        var fallbackCount = 0;
        for (var i = 0; i < active.length; i++) {
            var resolved = this._resolveUser(active[i].member_email, emailToId, this._rosterContext(rotaRow.name, rosterRow.name));
            if (!resolved.matched) fallbackCount++;
            members.push({type: 'user_member', user_id: resolved.id});
        }
        if (members.length === 0) {
            this._noteFallback('no_active_members_event_filled_with_fallback_user', this._rosterContext(rotaRow.name, rosterRow.name), '');
            members = [{type: 'user_member', user_id: this.FALLBACK_USER_ID}];
            fallbackCount = 1;
        }
        if (fallbackCount) {
            this._log('info', '  note: ' + fallbackCount + '/' + members.length + ' slot(s) in "' + rosterRow.name +
                '" (' + rotaRow.name + ') filled with the fallback user');
        }

        var shiftsPerMember = this._shiftsPerMember(window, intervalType, intervalCount);
        var alignment = this._rotationAlignment(rosterRow, window, tzName, shiftsPerMember, members.length, intervalType, active, asOf);
        var rotationOffset = alignment.offset;
        var eventAnchorUtcIso = alignment.anchorUtcIso;
        if (eventAnchorUtcIso !== window.anchorUtcIso) {
            this._log('info', '  note: moved "' + rosterRow.name + '" (' + rotaRow.name + ')\'s start_time from ' + window.anchorUtcIso +
                ' to ' + eventAnchorUtcIso + ' so its handoffs land on the roster\'s rotate-on weekday (dow_for_rotate / ' +
                'rotation_start_date) instead of the coverage window\'s anchor weekday');
        }
        if (rotationOffset && alignment.groundTruth) {
            this._log('info', '  note: rotating "' + rosterRow.name + '" (' + rotaRow.name + ')\'s member order by ' +
                rotationOffset + '/' + members.length + ' to match who ServiceNow\'s own rotation_schedule has on ' +
                'call right now (ground truth -- see _groundTruthMemberIndex)');
        } else if (rotationOffset) {
            this._log('info', '  note: rotating "' + rosterRow.name + '" (' + rotaRow.name + ')\'s member order by ' +
                rotationOffset + '/' + members.length + ' to align with rotation_start_date (' +
                rosterRow.rotation_start_date + ') -- its coverage window\'s own anchor date disagrees with ' +
                'that by enough whole shift-blocks to otherwise put the wrong member first');
        }
        members = this._rotateForPhase(members, rotationOffset);

        this._registerEventRosters(rotaRow.name + ' - ' + rosterRow.name, [rosterRow.sys_id], 'single');
        return {
            name: rotaRow.name + ' - ' + rosterRow.name,
            start_time: this._zonedDateTime(eventAnchorUtcIso, tzName),
            end_time: this._zonedDateTime(this._addSecondsToUtcIso(eventAnchorUtcIso, window.durationSeconds), tzName),
            effective_since: effectiveSince,
            recurrence: [this._rruleForWindow(window)],
            assignment_strategy: {
                type: 'rotating_member_assignment_strategy',
                shifts_per_member: shiftsPerMember,
                members: members
            }
        };
    },

    // Builds ONE rotating v3 event from a detected alternating group of roster rows
    // (see _detectAlternatingGroups) whose rotas share an identical coverage shape
    // but sit on disjoint weeks of a shared repeat_count cycle -- e.g. Wintel's "On
    // shift 1a"/"On shift 1b", confirmed against real span rows (repeat_count=2
    // on both, anchors one week apart).
    //
    // This is the payoff for the v3 rewrite: the v2 file needed a hand-rolled
    // interleaved-users/rotation_turn_length_seconds hack (_buildAlternatingLayer,
    // _interleaveAlternatingUsers) to fake "week on/week off" on top of a schedule
    // model with no such native concept. Here it's just
    // rotating_member_assignment_strategy with shifts_per_member set to one full
    // week's worth of occurrences (see _shiftsPerMember) and each side's members
    // interleaved into the rotation order -- the SAME interleaving algorithm as the
    // v2 file (_interleaveAlternatingUsers, kept, operating on plain user id strings
    // now rather than pre-wrapped {user:{id,type}} objects), just fed into a
    // members list PagerDuty rotates through natively instead of a synthetic
    // multi-week rotation_turn_length_seconds.
    //
    // orderedRows must already be in phase order (index 0 = whichever side's own
    // span anchors first) -- _detectAlternatingGroups guarantees this.
    _buildAlternatingEvent: function(orderedRows, sharedWindow, snow, asOf, emailToId, tzName) {
        var sideUserIdLists = [];
        var names = [];
        for (var i = 0; i < orderedRows.length; i++) {
            var row = orderedRows[i];
            var memberRows = snow.membersByRosterSysId[row.sys_id] || [];
            var active = this._activeMemberRows(memberRows, asOf);
            var sideIds = [];
            for (var a = 0; a < active.length; a++) {
                sideIds.push(this._resolveUser(active[a].member_email, emailToId,
                    this._rosterContext((snow.rotaBySysId[row.rota_sys_id] || {}).name, row.name)).id);
            }
            if (sideIds.length === 0) {
                this._noteFallback('no_active_members_event_filled_with_fallback_user',
                    this._rosterContext((snow.rotaBySysId[row.rota_sys_id] || {}).name, row.name), '');
                sideIds = [this.FALLBACK_USER_ID];
            }
            sideUserIdLists.push(sideIds);
            names.push(row.name);
        }

        var interleavedIds = this._interleaveAlternatingUsers(sideUserIdLists);
        var members = [];
        for (var m = 0; m < interleavedIds.length; m++) {
            members.push({type: 'user_member', user_id: interleavedIds[m]});
        }
        var sideRosterIds = [];
        for (var sr = 0; sr < orderedRows.length; sr++) sideRosterIds.push(orderedRows[sr].sys_id);
        this._registerEventRosters(names.join(' / alternating with / '), sideRosterIds, 'alternating');

        return {
            name: names.join(' / alternating with / '),
            start_time: this._zonedDateTime(sharedWindow.anchorUtcIso, tzName),
            end_time: this._zonedDateTime(this._addSecondsToUtcIso(sharedWindow.anchorUtcIso, sharedWindow.durationSeconds), tzName),
            // Alternation phase comes from the coverage window's own anchor, not any
            // one side's rotation_start_date -- there's no single "right" side to
            // pick that from, and the window anchor is what _detectAlternatingGroups
            // already validated as the real signal.
            effective_since: sharedWindow.anchorUtcIso,
            recurrence: [this._rruleForWindow(sharedWindow)],
            assignment_strategy: {
                type: 'rotating_member_assignment_strategy',
                shifts_per_member: this._shiftsPerMember(sharedWindow, 'weekly', 1),
                members: members
            }
        };
    },

    // Round-robins N side-lists of PagerDuty user IDs into one flat rotation array:
    // [A1,B1,A2,B2,...]. A side shorter than the longest cycles back to its own start
    // (list[round % list.length]) instead of running out, so its members still get
    // equal turns over the full period. Same algorithm as the v2 file's version --
    // only the element shape changed (plain ID strings here; v3's ShiftMember
    // wrapping happens at the call site instead of being baked into this list).
    _interleaveAlternatingUsers: function(sideUserIdLists) {
        var maxLen = 1;
        for (var s = 0; s < sideUserIdLists.length; s++) maxLen = Math.max(maxLen, sideUserIdLists[s].length);
        var merged = [];
        for (var round = 0; round < maxLen; round++) {
            for (var side = 0; side < sideUserIdLists.length; side++) {
                var list = sideUserIdLists[side];
                merged.push(list[round % list.length]);
            }
        }
        return merged;
    },

    // For rows that share an IDENTICAL coverage window AND anchor (not just an
    // overlapping one) -- e.g. Wintel's "Management Escalation APAC" and "Escalation
    // CAL CECP (Manila)", confirmed via the fix scripts (../servicenow/) to have the
    // same window and anchor with no repeat_count evidence of alternation. v3's
    // every_member_assignment_strategy is the direct, native representation of
    // "these people are all on-call together for this shift" -- everyone ends up in
    // ONE event's members list, so this doesn't run into the rotation-can-only-hold-
    // one-event constraint ASSUMPTION 2 in the file header describes (that's about
    // SEPARATE events in the same rotation, not multiple members in one event).
    _buildEveryMemberEvent: function(rows, sharedWindow, snow, asOf, emailToId, tzName, eventName) {
        var members = [];
        var names = [];
        for (var i = 0; i < rows.length; i++) {
            var memberRows = snow.membersByRosterSysId[rows[i].sys_id] || [];
            var active = this._activeMemberRows(memberRows, asOf);
            var rowContext = this._rosterContext((snow.rotaBySysId[rows[i].rota_sys_id] || {}).name, rows[i].name);
            if (active.length === 0) {
                this._noteFallback('no_active_members_event_filled_with_fallback_user', rowContext, '');
                members.push({type: 'user_member', user_id: this.FALLBACK_USER_ID});
            } else {
                for (var a = 0; a < active.length; a++) {
                    members.push({type: 'user_member', user_id: this._resolveUser(active[a].member_email, emailToId, rowContext).id});
                }
            }
            names.push(rows[i].name);
        }
        var everyMemberRosterIds = [];
        for (var er = 0; er < rows.length; er++) everyMemberRosterIds.push(rows[er].sys_id);
        this._registerEventRosters(eventName || names.join(' + '), everyMemberRosterIds, 'every_member');

        return {
            name: eventName || names.join(' + '),
            start_time: this._zonedDateTime(sharedWindow.anchorUtcIso, tzName),
            end_time: this._zonedDateTime(this._addSecondsToUtcIso(sharedWindow.anchorUtcIso, sharedWindow.durationSeconds), tzName),
            effective_since: sharedWindow.anchorUtcIso,
            recurrence: [this._rruleForWindow(sharedWindow)],
            assignment_strategy: {
                type: 'every_member_assignment_strategy',
                members: members
            }
        };
    },

    // Converts a wall-clock date+time in an arbitrary IANA time zone to a UTC ISO8601
    // string.
    //
    // Earlier version of this function used session.setTimeZoneName(tzName) +
    // GlideDateTime.setDisplayValueInternal() to get a proper, DST-aware conversion.
    // That's blocked in this scoped app -- confirmed live: "Cannot find function
    // setTimeZoneName in object com.glide.script.fencing.ScopedGlideSession." A
    // follow-up attempt with a hardcoded STANDARD_UTC_OFFSET_SECONDS table worked but
    // was standard-time only (wrong by an hour for DST-observing zones roughly half
    // the year).
    //
    // GlideScheduleDateTime -- an undocumented class (not on ServiceNow's official
    // scoped GlideDateTime API reference, current Australia release included, checked
    // directly) but reported working by multiple independent developers, and now
    // confirmed live in this exact scoped app -- fixes this properly. Its
    // 'TZID=<IANA zone>;<yyyy-MM-dd HH:mm:ss>' constructor form interprets the
    // datetime as wall-clock time IN that zone and converts to UTC, DST included:
    // confirmed against real data (TZID=America/New_York;2026-07-15 19:00:00 ->
    // 2026-07-15 23:00:00, the correct EDT/UTC-4 answer for a July date -- the
    // hardcoded table would have used standard-time UTC-5 and gotten 00:00:00, an
    // hour off). String(gsdt) returns that UTC result as a plain 'yyyy-MM-dd
    // HH:mm:ss' value, same format GlideDateTime.getValue() uses.
    //
    // Given the "undocumented, mixed reliability" reports about this class
    // elsewhere, STANDARD_UTC_OFFSET_SECONDS is kept as a fallback (standard-time
    // only, same limitation as before) if GlideScheduleDateTime throws or returns
    // something unexpected -- so a construction that isn't recognized degrades to
    // "less accurate" rather than "crashes the sync."
    //
    // The compact-date parsing this still depends on: cmn_rota_roster.
    // rotation_start_date/rotation_start_time -- like cmn_schedule_span's date fields
    // (see _parseScheduleDateTime) -- return a compact, separator-less internal value
    // ('20260715'/'190000'), not the usual 'yyyy-MM-dd'/'HH:mm:ss'.
    // _normalizeRosterDate()/_normalizeRosterTime() below convert the compact form to
    // canonical first; they pass an already-canonical value through unchanged, in
    // case this varies by instance.
    _localizedIso: function(dateStr, timeStr, tzName) {
        var canonicalTz = this._canonicalizeTimeZone(tzName);
        var normalizedValue = this._normalizeRosterDate(dateStr) + ' ' + this._normalizeRosterTime(timeStr);
        // ServiceNow's Java knows every zone it offers, so convert wall-clock time in the rota's REAL zone
        // when PagerDuty only has an approximation of it; exact equivalents give the same answer either way.
        var conversionTz = (tzName && this.TZ_APPROXIMATE_ALIASES.hasOwnProperty(tzName)) ? tzName : canonicalTz;
        try {
            var gsdt = new GlideScheduleDateTime('TZID=' + conversionTz + ';' + normalizedValue);
            var utcValue = String(gsdt);
            if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(utcValue)) {
                return utcValue.replace(' ', 'T') + 'Z';
            }
            this._log('warn', 'PagerDutySync: GlideScheduleDateTime("TZID=' + canonicalTz + ';' + normalizedValue + '") ' +
                'produced an unexpected value ("' + utcValue + '"); falling back to the standard-time-only offset table');
        } catch (e) {
            this._log('warn', 'PagerDutySync: GlideScheduleDateTime threw for "' + canonicalTz + '" (' + e +
                '); falling back to the standard-time-only offset table');
        }
        return this._localizedIsoViaOffsetTable(normalizedValue, canonicalTz, dateStr, timeStr);
    },

    // Fallback for _localizedIso -- see that function's comment.
    _localizedIsoViaOffsetTable: function(normalizedValue, canonicalTz, dateStr, timeStr) {
        var gdt = new GlideDateTime(normalizedValue);
        var offsetSeconds = this.STANDARD_UTC_OFFSET_SECONDS.hasOwnProperty(canonicalTz)
            ? this.STANDARD_UTC_OFFSET_SECONDS[canonicalTz] : null;
        if (offsetSeconds === null) {
            this._log('warn', 'PagerDutySync: no known UTC offset for "' + canonicalTz + '" either; treating ' + dateStr + ' ' +
                timeStr + ' as literal UTC (no conversion applied) -- add it to STANDARD_UTC_OFFSET_SECONDS ' +
                'if this zone is really in use');
        } else {
            gdt.addSeconds(-offsetSeconds); // local wall-clock + offset = UTC, so UTC = local - offset
        }
        return gdt.getValue().replace(' ', 'T') + 'Z';
    },

    // Resolves the UTC instant a roster's own member-rotation phase should anchor
    // to (an event's effective_since). Prefers the roster's own recorded
    // rotation_start_date/rotation_start_time (localized via _localizedIso); if
    // either is blank -- confirmed happens on real data, see README "Known gaps"
    // -- falls back to fallbackAnchorUtcIso (the roster's own coverage window
    // anchor, always available here since _buildEvent always has a window -- see
    // _defaultAlwaysOnWindow for the single_region/no-coverage-window case) or,
    // failing that, FIXED_FALLBACK_ANCHOR_ISO. Never falls back to "now" -- see
    // that constant's comment for why.
    _rotationPhaseAnchorIso: function(rosterRow, tzName, fallbackAnchorUtcIso) {
        if (this._hasRotationStart(rosterRow)) {
            return this._localizedIso(rosterRow.rotation_start_date, this._rotationStartTime(rosterRow), tzName);
        }
        this._log('warn', 'PagerDutySync: roster ' + rosterRow.sys_id + ' (' + rosterRow.name + ') has no ' +
            'rotation_start_date; using a fallback anchor for its rotation phase instead ' +
            '-- which member appears "current" here is not derived from real ServiceNow data');
        return fallbackAnchorUtcIso || this.FIXED_FALLBACK_ANCHOR_ISO;
    },

    // ------------------------------------------------------------------------------
    // ROTATION PHASE ALIGNMENT
    //
    // effective_since (above) does NOT control which member PagerDuty shows as
    // currently on-call -- confirmed against PagerDuty's own v3 API reference for
    // POST .../events: "effective_since... When this event starts producing
    // shifts (UTC)" is a visibility floor, and separately, "past values are
    // clamped to now" (confirmed live: every event's effective_since reads back
    // as the moment of the most recent sync, regardless of what's sent). The
    // event description there is explicit that phase comes from a different
    // triple entirely: "a recurring time window (start_time, end_time,
    // recurrence)" -- i.e. occurrence position is counted from start_time, which
    // this file derives from the coverage window's own span anchor
    // (window.anchorUtcIso), NOT from rotation_start_date. Nothing forces those
    // two dates to agree, and in real data they usually don't (confirmed live:
    // 356-357 days apart for one customer's rota, which happens to land exactly
    // on a half-cycle boundary -- a permanent, deterministic member-position
    // swap, not an intermittent glitch). rotation_start_date genuinely has zero
    // effect on which member shows as on-call without this section.
    //
    // Since start_time can't be moved without either breaking the coverage-window
    // shape or (for a BYDAY pattern) risking landing on an uncovered weekday, the
    // fix instead rotates the *members array* by however many shift-blocks
    // separate window.anchorUtcIso from rotation_start_date, so occurrence 0 at
    // start_time lines up with whichever member should really be first as of
    // rotation_start_date. A blank rotation_start_date (_isBlankRosterValue)
    // leaves the array unrotated -- same "no real anchor to align to" philosophy
    // _rotationPhaseAnchorIso already applies to effective_since.
    // ------------------------------------------------------------------------------

    // The handoff WEEKDAY, not just the phase. PagerDuty hands off every
    // shiftsPerMember occurrences counted from start_time, so for an every-day
    // window the handoff weekday is simply start_time's weekday -- which comes from
    // the coverage window, not from anything the roster says. ServiceNow's is
    // `dow_for_rotate` ("Day of week for rotation" on the roster form) when set,
    // otherwise the weekday of rotation_start_date. Confirmed against ServiceNow's
    // own engine on a scratch roster (Wednesday start date, Monday rotate-on day):
    // the first member's block runs Monday-Sunday of the week CONTAINING the start
    // date, i.e. blocks are aligned back to the rotate-on weekday on or before the
    // start date, the next member starts the following Monday, and so on. It is
    // neither a short first partial week nor a first block starting at the next
    // Monday. (rotation_start_dow, the other day-of-week field, is '1' on every
    // roster in a real 123-roster export -- a constant, not information.)
    //
    // So for a weekly-interval roster on an every-day window, this (a) finds that
    // aligned rotation start date, (b) moves start_time EARLIER by whole local days
    // so an integral number of blocks separates it from that date -- earlier
    // rather than later, so no occurrence is ever lost -- which puts PagerDuty's
    // handoffs on the same weekday as ServiceNow's, and (c) rotates the members
    // array by the whole-block count so the right person is first. Everything
    // else (BYDAY windows, daily-interval rosters) falls through to
    // _rotationMemberOffset unchanged: none of the real data needing this used
    // either, and a BYDAY window's handoff may land on an uncovered weekday.
    // Returns {offset, anchorUtcIso}; anchorUtcIso is the window's own unless moved.
    // rosterRow/window/tzName/shiftsPerMember/memberCount/intervalType are as
    // before; `active` (the roster's currently-active member rows, in the same
    // order the caller's members array is built from) and `asOf` (the sync's
    // "now") are new -- both optional, but omitting them just means this can
    // only ever fall back to the date-math estimate below, never the real fix.
    _rotationAlignment: function(rosterRow, window, tzName, shiftsPerMember, memberCount, intervalType, active, asOf) {
        var unchanged = {offset: 0, anchorUtcIso: window.anchorUtcIso};
        if (memberCount <= 1 || !this._hasRotationStart(rosterRow)) return unchanged;

        // Step 1: where the event's start_time actually lands (and so which
        // weekday its handoffs fall on) -- unaffected by anything below, since
        // that's governed by start_time's weekday, not by which array slot holds
        // which member. Unchanged from before this ground-truth work.
        var anchorUtcIso = window.anchorUtcIso;
        var dateMathOffset;
        if (intervalType === 'weekly' && this._daysAreEveryDay(window.days)) {
            var anchorLocalDate = this._localDateForUtcAnchor(window.anchorUtcIso, tzName);
            if (!anchorLocalDate) return unchanged;

            var rotationDate = this._normalizeRosterDate(rosterRow.rotation_start_date);
            var rotationWeekday = this._weekdayOfDateStr(rotationDate);
            var dow = parseInt(rosterRow.dow_for_rotate, 10);
            if (isNaN(dow) || dow < 1 || dow > 7) dow = rotationWeekday;
            var gridDate = this._shiftDateStr(rotationDate, -(((rotationWeekday - dow) % 7 + 7) % 7));

            var blockDays = shiftsPerMember; // every-day window: one occurrence per day
            var daysToGrid = Math.round(this._dateDiffSeconds(anchorLocalDate + ' 00:00:00', gridDate + ' 00:00:00') / 86400);
            var gridBlocks = daysToGrid > 0 ? Math.ceil(daysToGrid / blockDays) : 0;
            var alignedDate = this._shiftDateStr(gridDate, -gridBlocks * blockDays);
            var shiftDays = Math.round(this._dateDiffSeconds(anchorLocalDate + ' 00:00:00', alignedDate + ' 00:00:00') / 86400);

            anchorUtcIso = shiftDays === 0 ? window.anchorUtcIso : this._shiftAnchorLocalDays(window.anchorUtcIso, anchorLocalDate, tzName, shiftDays);
            dateMathOffset = ((-gridBlocks % memberCount) + memberCount) % memberCount;
        } else {
            dateMathOffset = this._rotationMemberOffset(rosterRow, window, tzName, shiftsPerMember, memberCount);
        }

        // Step 2: WHO goes in which slot. Ask ServiceNow's own live on-call
        // engine who it really has on call `asOf`, and back-solve the array
        // rotation that reproduces that -- see _groundTruthMemberIndex for why
        // date-math (Step 1's dateMathOffset, or _rotationMemberOffset) can't
        // be trusted for this on its own: it implicitly assumes the member
        // COUNT has been constant since rotation_start_date, which a real
        // "someone joined/left the rotation" edit breaks. Falls back to the
        // date-math estimate only when ServiceNow's own live lookup finds
        // nothing for this roster at `asOf`.
        if (active && asOf) {
            var groundTruth = this._groundTruthMemberIndex(active, rosterRow.rota_sys_id, rosterRow.sys_id, asOf);

            // Diagnostic trail -- logs the outcome for every roster ground truth
            // is even attempted on, not just when it fails. Kept permanent (not
            // a one-off investigation probe) since "did this actually find an
            // answer, right now, for this roster" is worth being able to check
            // on any future run without a separate script.
            this._log('info', '  ground-truth check (' + rosterRow.name + '): live on-call lookup -> ' +
                (groundTruth.index >= 0 ? ('found via ' + groundTruth.source + ', index ' + groundTruth.index) :
                    'not found (checked exact instant and nearest future occurrence)'));

            if (groundTruth.index >= 0) {
                var groundTruthOffset = this._offsetForGroundTruth(anchorUtcIso, window, tzName, shiftsPerMember, memberCount, groundTruth.checkInstant, groundTruth.index);
                if (groundTruthOffset !== null) {
                    if (groundTruthOffset !== dateMathOffset) {
                        this._log('info', '  note: ground-truth on-call lookup (' + rosterRow.name +
                            ') disagrees with the rotation_start_date estimate (offset ' + groundTruthOffset + ' vs ' + dateMathOffset +
                            ') -- likely roster membership has changed since rotation_start_date; using the ground-truth value');
                    }
                    return {offset: groundTruthOffset, anchorUtcIso: anchorUtcIso, groundTruth: true};
                }
            }
        }
        return {offset: dateMathOffset, anchorUtcIso: anchorUtcIso, groundTruth: false};
    },

    // Finds which member in `active` ServiceNow's own on-call engine actually
    // has active RIGHT NOW, by calling the exact same live computation its own
    // on-call calendar widget uses (OCRotationV2.getSpans(), via
    // _getSpansForRota below) rather than reading either engine's own cached/
    // materialized field directly.
    //
    // Replaces two earlier, field-reading approaches -- both confirmed
    // unreliable on a real customer instance, for reasons never fully
    // resolved:
    //   - cmn_rota_member.rotation_schedule (the old engine's own materialized
    //     per-member schedule): confirmed live that reading it via
    //     `new GlideSchedule(scheduleSysId)` can silently return the WRONG
    //     answer (isValid() true, isInSchedule() false, for a date the span
    //     unambiguously covers) -- a bug in that constructor form specifically,
    //     not the data. Fixing it (rebuilding via addTimeSpan() instead) only
    //     helps when the field is actually populated, and on a real customer
    //     instance it was null for an entire group's rosters.
    //   - cmn_rota_roster.rotation_payload (the 2024 schedule engine's own
    //     JSON): confirmed live (by forcing a test roster onto the new engine)
    //     that ServiceNow does NOT durably persist this field at rest -- it's a
    //     write-on-compute cache, populated only as a side effect of something
    //     actually calling the live span-computation path. A real customer's
    //     export and this sync's own GlideRecord reads both consistently saw
    //     it blank; the one time it read populated was almost certainly a
    //     transient snapshot from something else (a calendar view) having just
    //     triggered that computation, not a stable value to depend on reading
    //     cold.
    //
    // getSpans() also sidesteps needing to determine which engine a rota is on
    // at all -- OCRotationV2.getSpans() makes that call internally
    // (OnCallRotation.isShiftOnNewEngine(rotaGr)), which is itself one of the
    // unreliable reads above. Confirmed live both ways on a PDI: matched
    // PagerDuty's own live on-call display exactly for an old-engine roster
    // (Hardware US Primary), and reproduced a real customer's exact reported
    // on-call sequence for a forced-new-engine roster (member added, engine
    // upgraded, in the same order the customer's real timeline did it).
    //
    // Provide-coverage and time-off spans don't move this answer: coverage comes
    // back as a separate roster_schedule_span row (dropped by the table filter in
    // _getSpansForRota) and time off as a separate 'timeoff' row, leaving the
    // member's own cmn_rota_member span in place -- so this reports the NOMINAL
    // rotation, not a substitute. Tested on both engines; see README.
    //
    // Returns {index, checkInstant, source} -- index into `active` (-1 if
    // unresolvable), checkInstant (a GlideDateTime) is the real instant that
    // index was actually confirmed at (NOT always `asOf` itself -- see below),
    // and source is a short string for logging. Callers fall back to
    // date-math when index is -1 (e.g. the rota has no coverage-window span
    // of its own yet, or every lookup below errors).
    //
    // Tries the exact instant `asOf` first (via _getSpansForRota) -- correct
    // and cheap whenever the sync happens to run while someone's actually on
    // call. Falls back to _getSpansForRotaForward (the nearest FUTURE
    // occurrence) only when that comes up empty -- confirmed live against a
    // real customer group (Major Incident (Global)) whose regions' coverage
    // windows don't sum to a full 24h (NA 12:00:30-21:00:30Z, EMEA
    // 21:01-01:00Z, leaving an ~11.5h daily gap): a sync that happens to run
    // during that gap has no "right now" to check for either roster at all,
    // even though the rotation itself is perfectly well-defined.
    //
    // Deliberately searches FORWARD only, never backward: _offsetForGroundTruth
    // just needs ONE trustworthy (instant, member) pair to back-solve the
    // array's offset -- but a PAST occurrence risks being a stale,
    // pre-membership-change read (ServiceNow doesn't retroactively recompute
    // history when a member is added/removed -- see this file's own notes on
    // that), whereas anything ServiceNow reports about a FUTURE instant is
    // necessarily computed fresh as of right now, so it can never be stale
    // relative to an edit that's already happened.
    _groundTruthMemberIndex: function(active, rotaSysId, rosterSysId, asOf) {
        var entry = this._getSpansForRota(rotaSysId, asOf)[rosterSysId];
        var source = 'exact instant';
        if (!entry) {
            entry = this._getSpansForRotaForward(rotaSysId, asOf)[rosterSysId];
            source = 'nearest future occurrence';
        }
        if (!entry) return {index: -1, checkInstant: null, source: null};
        for (var i = 0; i < active.length; i++) {
            if (active[i].member_sys_id === entry.userId) return {index: i, checkInstant: entry.checkInstant, source: source};
        }
        return {index: -1, checkInstant: null, source: null};
    },

    // Calls ServiceNow's own live on-call computation for every roster on
    // `rotaSysId` at once, at the single instant `asOf`, and returns a
    // {rosterSysId: {userId, checkInstant}} map -- checkInstant is always
    // `asOf` itself here (this is the exact-instant path); kept as an object
    // rather than a plain user_id so the caller has one consistent shape
    // whether the answer came from here or from _getSpansForRotaForward.
    // Filtered to 'cmn_rota_member' entries (OCRotationV2.getSpans() also
    // returns 'cmn_schedule_span' entries for the rota's own coverage window,
    // not relevant here).
    //
    // Memoized per (rota, asOf) for the lifetime of this PagerDutySync
    // instance -- getSpans() is a real computation, not a field read, and a
    // sync's several rosters on the same rota share one call instead of
    // recomputing per roster.
    _getSpansForRota: function(rotaSysId, asOf) {
        this._rotaSpansCache = this._rotaSpansCache || {};
        var cacheKey = rotaSysId + '|' + asOf.getValue();
        if (this._rotaSpansCache.hasOwnProperty(cacheKey)) return this._rotaSpansCache[cacheKey];

        var result = {};
        try {
            var start = new GlideDateTime(asOf);
            var end = new GlideDateTime(asOf);
            end.addSeconds(1);
            var spans = new OCRotationV2()
                .setStartDate(start.getDisplayValueInternal(), true)
                .setEndDate(end.getDisplayValueInternal(), true, true)
                .setRotaIds(rotaSysId)
                .getSpans();
            for (var i = 0; i < spans.length; i++) {
                if (spans[i].table === 'cmn_rota_member' && spans[i].roster_id) {
                    result[spans[i].roster_id] = {userId: spans[i].user_id, checkInstant: asOf};
                }
            }
        } catch (e) {
            this._log('warn', 'PagerDutySync: OCRotationV2.getSpans() failed for rota ' + rotaSysId + ': ' + e);
        }
        this._rotaSpansCache[cacheKey] = result;
        return result;
    },

    // Fallback for _groundTruthMemberIndex when the exact-instant check finds
    // nothing (see that function's own comment for why this searches forward
    // only). Finds the NEAREST future 'cmn_rota_member' occurrence per roster
    // -- earliest start time >= asOf -- across an 8-day forward window
    // (comfortably covers even a weekly rotation_interval_type, not just the
    // daily case that motivated this, in one bounded call) and returns
    // {rosterSysId: {userId, checkInstant}}, where checkInstant is that
    // occurrence's own start time (a GlideDateTime), NOT `asOf` -- the caller
    // (_offsetForGroundTruth) back-solves the array's offset from whichever
    // real instant it's given, so handing it the instant ground truth was
    // actually confirmed at, rather than `asOf` itself, is what makes this
    // correct regardless of how many handoffs lie between `asOf` and that
    // found occurrence.
    //
    // Memoized separately from _getSpansForRota's own cache (same (rota,asOf)
    // keying) -- a materially more expensive call (multi-day window), only
    // worth making when the cheap exact check already came up empty.
    _getSpansForRotaForward: function(rotaSysId, asOf) {
        this._rotaSpansForwardCache = this._rotaSpansForwardCache || {};
        var cacheKey = rotaSysId + '|' + asOf.getValue();
        if (this._rotaSpansForwardCache.hasOwnProperty(cacheKey)) return this._rotaSpansForwardCache[cacheKey];

        var result = {};
        try {
            var start = new GlideDateTime(asOf);
            var end = new GlideDateTime(asOf);
            end.addDaysUTC(8);
            var spans = new OCRotationV2()
                .setStartDate(start.getDisplayValueInternal(), true)
                .setEndDate(end.getDisplayValueInternal(), true, true)
                .setRotaIds(rotaSysId)
                .getSpans();
            for (var i = 0; i < spans.length; i++) {
                var sp = spans[i];
                if (sp.table !== 'cmn_rota_member' || !sp.roster_id) continue;
                // sp.start/sp.end are GlideDateTime.getDisplayValueInternal() strings
                // (both engines -- see OCRotationV2.formatEvent and OnCallSpansSNC),
                // i.e. local to whatever session/execution context ran getSpans(),
                // with no timezone marker -- NOT UTC despite the look of the string.
                // new GlideDateTime(sp.start) would silently misread that local value
                // as UTC, off by however many hours that session's timezone happens to
                // be from UTC (found empirically as a real 7-hour bug on this PDI: a
                // background-script context defaulting to a Pacific-time offset). Use
                // startNumeric instead -- a plain UTC epoch-millisecond value, immune
                // to session timezone entirely.
                var spanStart = new GlideDateTime();
                spanStart.setNumericValue(parseInt(sp.startNumeric, 10));
                if (!result.hasOwnProperty(sp.roster_id) || spanStart.getNumericValue() < result[sp.roster_id].checkInstant.getNumericValue()) {
                    result[sp.roster_id] = {userId: sp.user_id, checkInstant: spanStart};
                }
            }
        } catch (e) {
            this._log('warn', 'PagerDutySync: OCRotationV2.getSpans() (forward fallback) failed for rota ' + rotaSysId + ': ' + e);
        }
        this._rotaSpansForwardCache[cacheKey] = result;
        return result;
    },

    // Given that active[groundTruthIndex] is confirmed (via
    // _groundTruthMemberIndex) to be who ServiceNow really has on call at
    // `asOf`, solves for the array rotation that puts them in the matching
    // PagerDuty slot: PagerDuty selects rotated[blocksToNow mod N] as current at
    // `asOf` (rotated[k] = members[(k+offset) mod N] per _rotateForPhase, same
    // convention _rotationMemberOffset documents) -- for that to equal
    // members[groundTruthIndex], offset = (groundTruthIndex - blocksToNow) mod N.
    // blocksToNow is computed the same way _rotationMemberOffset always has
    // (occurrence-count from the event's own anchor to the target date, divided
    // by shiftsPerMember) -- just anchored to `asOf` (guaranteed to fall inside
    // ServiceNow's currently-open rotation pattern) instead of
    // rotation_start_date (which, after a membership change, may now fall
    // inside an old, since-capped segment of that pattern -- see
    // _groundTruthMemberIndex -- and so is no longer safe to use as the
    // ground-truth check instant, only as the date-math fallback's estimate).
    // Returns null (never 0) if either date can't be resolved, so callers can
    // tell "couldn't compute" from "computed, offset happens to be 0".
    _offsetForGroundTruth: function(anchorUtcIso, window, tzName, shiftsPerMember, memberCount, asOf, groundTruthIndex) {
        var anchorLocalDate = this._localDateForUtcAnchor(anchorUtcIso, tzName);
        var asOfUtcIso = asOf.getValue().replace(' ', 'T') + 'Z';
        var asOfLocalDate = this._localDateForUtcAnchor(asOfUtcIso, tzName);
        if (!anchorLocalDate || !asOfLocalDate) return null;

        var elapsedDays = Math.round(this._dateDiffSeconds(anchorLocalDate + ' 00:00:00', asOfLocalDate + ' 00:00:00') / 86400);
        var anchorWeekday = this._weekdayOfDateStr(anchorLocalDate);
        var occurrenceIndex = this._countCoveredDaysBetween(window.days, anchorWeekday, elapsedDays);
        var blocksToNow = Math.floor(occurrenceIndex / shiftsPerMember);

        return (((groundTruthIndex - blocksToNow) % memberCount) + memberCount) % memberCount;
    },

    // Moves an anchor instant by whole LOCAL calendar days, keeping its local
    // time-of-day (so a shift across a DST change moves the UTC instant by an hour
    // rather than drifting the local handoff time). The local time-of-day is the
    // anchor's offset from local midnight of its own local date.
    _shiftAnchorLocalDays: function(anchorUtcIso, anchorLocalDate, tzName, days) {
        var midnightUtc = this._localizedIso(anchorLocalDate, '00:00:00', tzName);
        var secondsIntoDay = this._dateDiffSeconds(midnightUtc.replace('T', ' ').replace(/Z$/, ''),
            anchorUtcIso.replace('T', ' ').replace(/Z$/, ''));
        return this._localizedIso(this._shiftDateStr(anchorLocalDate, days), this._secondsToTimeOfDay(secondsIntoDay), tzName);
    },

    // How many shift-blocks (of shiftsPerMember occurrences each) separate
    // window.anchorUtcIso from rosterRow.rotation_start_date, mod memberCount --
    // i.e. how far to rotate the members array so occurrence 0 lines up with the
    // roster's real intended first member. Returns 0 (no rotation) whenever
    // there's no real rotation_start_date to align to, or the local-date
    // resolution below can't pin one down -- fails safe to today's unrotated
    // behavior rather than guessing.
    _rotationMemberOffset: function(rosterRow, window, tzName, shiftsPerMember, memberCount) {
        if (memberCount <= 1) return 0; // nothing to rotate
        if (!this._hasRotationStart(rosterRow)) return 0;
        var anchorLocalDate = this._localDateForUtcAnchor(window.anchorUtcIso, tzName);
        if (!anchorLocalDate) return 0;

        var rotationDate = this._normalizeRosterDate(rosterRow.rotation_start_date);
        var elapsedDays = Math.round(this._dateDiffSeconds(anchorLocalDate + ' 00:00:00', rotationDate + ' 00:00:00') / 86400);
        if (elapsedDays === 0) return 0;

        var anchorWeekday = this._weekdayOfDateStr(anchorLocalDate);
        var occurrenceIndex = this._countCoveredDaysBetween(window.days, anchorWeekday, elapsedDays);
        var blocks = Math.floor(occurrenceIndex / shiftsPerMember);

        // _rotateForPhase defines rotated[k] = members[(k+offset) mod N] (rotate
        // LEFT by offset). PagerDuty selects rotated[blocks mod N] as current at
        // rotation_start_date, which expands to members[(blocks+offset) mod N] --
        // for that to land on members[0] (index 0, ServiceNow's intended "first"
        // member), offset must satisfy (blocks+offset) mod N == 0, i.e.
        // offset = -blocks mod N. NOT blocks mod N -- confirmed live via
        // exhaustive validation against real multi-region data: for N=2 (NA/
        // LATAM) blocks mod N and -blocks mod N always coincide (a coincidence of
        // mod-2 arithmetic, since -x = x mod 2 for any integer x), which is
        // exactly why the 2-member cases this was first built and tested against
        // never exposed the missing negation -- N=3/N=4 regions (several other
        // groups' EMEA/APAC-2/Americas rosters) diverge from it in most cases.
        return (((-blocks % memberCount) + memberCount) % memberCount);
    },

    // Finds the local calendar date ('YYYY-MM-DD', in tzName) that anchorUtcIso
    // falls on -- i.e. the real local date of window.anchorUtcIso. Confirmed live
    // that window.startTimeOfDay is NOT a local time-of-day (it's extracted
    // straight from the already-UTC-labeled span value in _computeCoverageWindow,
    // so it's the UTC clock reading) -- an earlier version of this function
    // wrongly fed it into _localizedIso as if it were local, which only
    // coincidentally works when the real UTC offset happens to be a whole number
    // of hours that doesn't cross a day boundary; it silently failed (safely --
    // logged a warning and left the event unrotated, no corruption) for
    // Hardware's own Weekend rota, whose real UTC-7 PDT offset does cross one.
    // This version doesn't need to know any time-of-day at all: for each
    // candidate date, _localizedIso of that date's local midnight and local
    // 23:59:59 bracket the full UTC range that local calendar day spans (ISO8601
    // strings compare correctly as plain strings, chronological order matches
    // lexical order) -- whichever candidate's bracket contains anchorUtcIso is
    // the real local date, regardless of what time of day the anchor actually is.
    // Reuses the already-proven local->UTC direction (_localizedIso) rather than
    // adding a second, independent UTC->local conversion path; the true local
    // date is always within 1 day of anchorUtcIso's own UTC date (no real-world
    // UTC offset exceeds 24h), so trying that date and its two neighbors is
    // exhaustive, not a heuristic.
    _localDateForUtcAnchor: function(anchorUtcIso, tzName) {
        var utcDatePart = anchorUtcIso.substring(0, 10);
        var candidates = [utcDatePart, this._shiftDateStr(utcDatePart, -1), this._shiftDateStr(utcDatePart, 1)];
        for (var i = 0; i < candidates.length; i++) {
            var dayStartUtc = this._localizedIso(candidates[i], '00:00:00', tzName);
            var dayEndUtc = this._localizedIso(candidates[i], '23:59:59', tzName);
            if (anchorUtcIso >= dayStartUtc && anchorUtcIso <= dayEndUtc) return candidates[i];
        }
        this._log('warn', 'PagerDutySync: could not resolve the local calendar date for anchor "' + anchorUtcIso +
            '" in zone "' + tzName + '" (tried ' + candidates.join(', ') + '); leaving this event\'s member ' +
            'order unrotated rather than guessing at rotation-phase alignment');
        return null;
    },

    // 'YYYY-MM-DD' -> 'YYYY-MM-DD', shifted by `days` (may be negative). Treated
    // as a plain calendar-date shift (addDaysUTC on a bare midnight instant), not
    // a real timezone-aware instant -- this is only ever used to generate the two
    // candidate dates either side of a UTC date part, never as a real moment.
    _shiftDateStr: function(dateStr, days) {
        var gdt = new GlideDateTime(dateStr + ' 00:00:00');
        gdt.addDaysUTC(days);
        return gdt.getValue().substring(0, 10);
    },

    // 'YYYY-MM-DD' -> 1(Monday)..7(Sunday), matching _decodeDaysOfWeek's
    // convention. Plain Gregorian-calendar arithmetic (JS Date, UTC-anchored so
    // there's no local-timezone ambiguity in what is purely an abstract "what
    // weekday is this date" fact, independent of any real timezone) -- not a
    // ServiceNow API call, so nothing here depends on GlideDateTime's day-of-week
    // support one way or the other.
    _weekdayOfDateStr: function(dateStr) {
        var parts = dateStr.split('-');
        var jsDay = new Date(Date.UTC(parseInt(parts[0], 10), parseInt(parts[1], 10) - 1, parseInt(parts[2], 10))).getUTCDay(); // 0=Sunday..6=Saturday
        return jsDay === 0 ? 7 : jsDay;
    },

    // Signed count of window-covered days in the `elapsedDays`-day span starting
    // at (and including) a day with weekday `anchorWeekday` -- e.g. elapsedDays=7
    // with every day covered returns 7; elapsedDays=357 with every day covered
    // returns 357 (confirmed against real data: this is exactly NA's case, 357
    // days between its two anchors, both "every day" coverage). Decomposes into
    // whole weeks (each contributing exactly coveredDays.length occurrences,
    // regardless of which specific days those are) plus a bounded remainder check
    // (at most 6 iterations) for the partial week left over, rather than a
    // day-by-day walk across what can be a year or more -- same answer, no loop
    // over hundreds of iterations.
    _countCoveredDaysBetween: function(coveredDays, anchorWeekday, elapsedDays) {
        var sign = elapsedDays < 0 ? -1 : 1;
        var n = Math.abs(elapsedDays);
        var fullWeeks = Math.floor(n / 7);
        var remainder = n % 7;
        var count = fullWeeks * coveredDays.length;
        for (var i = 0; i < remainder; i++) {
            var stepsFromAnchor = sign > 0 ? i : -(i + 1);
            var dow = (((anchorWeekday - 1 + stepsFromAnchor) % 7) + 7) % 7 + 1;
            if (coveredDays.indexOf(dow) !== -1) count++;
        }
        return sign * count;
    },

    // Rotates a members array left by `offset` positions (wrapping), e.g.
    // offset=1 on [A,B] -> [B,A]. offset=0 returns the same array unchanged (no
    // new array allocated) -- the common case, since most rosters' coverage
    // window and rotation_start_date already happen to agree.
    _rotateForPhase: function(members, offset) {
        if (!offset) return members;
        var n = members.length;
        var rotated = [];
        for (var i = 0; i < n; i++) rotated.push(members[(i + offset) % n]);
        return rotated;
    },

    // Confirmed live on real data: a blank cmn_rota_roster.rotation_start_date
    // doesn't always mean an empty string -- ServiceNow's own "unset" sentinel is
    // all zeros ("00000000"), which is truthy and would otherwise slip past a
    // plain `if (value)` check straight into _localizedIso, producing the same
    // kind of invalid-date garbage a truly blank value did before that fallback
    // existed (0000-00-00 isn't a real date).
    //
    // That all-zeros logic is only sound for a DATE. It was originally applied to
    // rotation_start_time too, which is wrong: "000000" is a perfectly real time
    // (midnight), and all-day rotations (rotation_all_day=true) routinely store
    // exactly that. Treating it as unset made every such roster look like it had
    // no rotation start at all -- confirmed live against a customer's SQLDBA
    // APAC-1 Primary (real rotation_start_date 2026-05-04, time 000000), which
    // silently skipped phase alignment and came out exactly one shift-block off
    // (PagerDuty had its 8-person cycle starting Oct 12, ServiceNow Oct 19); 14
    // rosters in that customer's export had the same shape. So: whether a roster
    // has a rotation start is decided by its DATE alone (_hasRotationStart), and
    // a blank/zero time on a real date just means midnight (_rotationStartTime).
    _isBlankRosterValue: function(raw) {
        return !raw || /^0+$/.test(raw);
    },

    _hasRotationStart: function(rosterRow) {
        return !this._isBlankRosterValue(rosterRow.rotation_start_date);
    },

    _rotationStartTime: function(rosterRow) {
        return rosterRow.rotation_start_time || '000000';
    },

    _normalizeRosterDate: function(raw) {
        var m = /^(\d{4})(\d{2})(\d{2})$/.exec(raw || '');
        return m ? (m[1] + '-' + m[2] + '-' + m[3]) : raw;
    },

    _normalizeRosterTime: function(raw) {
        var m = /^(\d{2})(\d{2})(\d{2})$/.exec(raw || '');
        return m ? (m[1] + ':' + m[2] + ':' + m[3]) : raw;
    },

    // x_pd_integration.sync_escalation_delay_override (minutes). When it holds a whole number
    // >= 1, every escalation delay the sync builds -- roster levels and catch-alls -- uses it
    // instead of the delay configured on the ServiceNow rotas. Blank means "use the rotas".
    // Anything else logs one warning and is ignored. Read once per PagerDutySync instance.
    _delayOverrideMinutes: function() {
        if (this._delayOverrideCache !== undefined) return this._delayOverrideCache;
        var raw = String(gs.getProperty('x_pd_integration.sync_escalation_delay_override') || '').trim();
        var result = null;
        if (raw) {
            if (/^\d+$/.test(raw) && parseInt(raw, 10) >= 1) {
                result = parseInt(raw, 10);
            } else {
                this._log('warn', 'PagerDutySync: x_pd_integration.sync_escalation_delay_override is "' + raw +
                    '", not a whole number of minutes >= 1; ignoring it and using the rotas\' escalation delays');
            }
        }
        this._delayOverrideCache = result;
        return result;
    },

    // x_pd_integration.sync_num_loops: how many times every synced escalation policy repeats
    // (PagerDuty's num_loops, 0-9). Blank means NUM_LOOPS (2). Anything else logs one warning
    // and uses NUM_LOOPS. Read once per PagerDutySync instance. Like the delay override,
    // changing it doesn't queue a sync by itself: a group picks it up on its next sync.
    _numLoops: function() {
        if (this._numLoopsCache !== undefined) return this._numLoopsCache;
        var raw = String(gs.getProperty('x_pd_integration.sync_num_loops') || '').trim();
        var result = this.NUM_LOOPS;
        if (raw) {
            if (/^\d+$/.test(raw) && parseInt(raw, 10) <= this.MAX_NUM_LOOPS) {
                result = parseInt(raw, 10);
            } else {
                this._log('warn', 'PagerDutySync: x_pd_integration.sync_num_loops is "' + raw + '", not a whole number from 0 to ' +
                    this.MAX_NUM_LOOPS + '; ignoring it and using ' + this.NUM_LOOPS);
            }
        }
        this._numLoopsCache = result;
        return result;
    },

    // time_before_escalation is a glide_duration field: getValue() returns a full
    // datetime string ("1970-01-01 00:15:00") whose HH:MM:SS is the actual duration,
    // not a plain seconds count. A bare parseInt() on that string reads only the
    // leading "1970" (stops at the first "-"), which is where a uniform, bogus
    // "33 minute" delay came from on every row -- 1970/60 rounded. Confirmed against
    // real cmn_rota_roster.time_before_escalation values; real values are 15/30 minutes
    // depending on role.
    _parseDelayMinutes: function(raw) {
        var override = this._delayOverrideMinutes();
        if (override !== null) return override;
        var m = /^\d{4}-\d{2}-\d{2} (\d{2}):(\d{2}):(\d{2})$/.exec(raw || '');
        if (!m) {
            this._log('error', 'PagerDutySync: unrecognized time_before_escalation format "' + raw + '"; defaulting delay to 1 minute');
            return 1;
        }
        var totalMinutes = (parseInt(m[1], 10) * 60) + parseInt(m[2], 10) + (parseInt(m[3], 10) / 60);
        return Math.max(1, Math.round(totalMinutes));
    },

    // ------------------------------------------------------------------------------
    // CATCH-ALL
    // ------------------------------------------------------------------------------

    _buildCatchAllRule: function(rotaRows, emailToId) {
        // cmn_rota.use_custom_escalation=true hides the catch_all field on the
        // ServiceNow form entirely (confirmed via the "Custom Escalation Hide
        // Fields" sys_ui_policy on cmn_rota: condition use_custom_escalation=true,
        // action catch_all visible=false) -- it's presented as an alternative to
        // catch_all, not an addition to it. A UI Policy only controls visibility,
        // not the underlying data, so a rota flipped to custom escalation after
        // already having a catch_all value would still have that stale value
        // sitting in the field -- reading it here would apply escalation logic
        // ServiceNow's own form no longer treats as active. There is nothing else
        // to read in its place: ServiceNow doesn't model "custom escalation" as
        // structured data anywhere (the likely-sounding cmn_rota_escalation table
        // is unrelated -- part of the generic event-notification framework, empty
        // in this instance, not referenced by cmn_rota at all) -- so a rota with
        // use_custom_escalation=true contributes no catch-all rule, and whatever
        // its real custom escalation is lives entirely outside ServiceNow, outside
        // this sync's reach. See README's "Custom escalation" section.
        var catchAllTypes = {};
        var rowsByType = {};
        for (var i = 0; i < rotaRows.length; i++) {
            if (rotaRows[i].use_custom_escalation) continue;
            var v = (rotaRows[i].catch_all || '').replace(/^\s+|\s+$/g, '');
            if (!v) continue;
            catchAllTypes[v] = true;
            if (!rowsByType.hasOwnProperty(v)) rowsByType[v] = [];
            rowsByType[v].push(rotaRows[i]);
        }
        var anyType = false;
        for (var t in catchAllTypes) { if (catchAllTypes.hasOwnProperty(t)) anyType = true; }
        if (!anyType) return null;

        var unhandled = [];
        for (var t2 in catchAllTypes) {
            if (catchAllTypes.hasOwnProperty(t2) && !this.HANDLED_CATCH_ALL_TYPES.hasOwnProperty(t2)) unhandled.push(t2);
        }
        if (unhandled.length > 0) {
            this._log('warn', 'catch_all type(s) [' + unhandled.join(', ') + '] found but not handled; no rule added for these');
        }

        // group_manager takes priority over individual if a group's rotas somehow
        // disagree (different regions configured differently) -- matches this
        // function's pre-existing behavior of picking one winner rather than
        // building multiple catch-all rules, just extended to a second type
        // instead of silently dropping it.
        var userId, sourceRows;
        if (catchAllTypes.hasOwnProperty('group_manager')) {
            sourceRows = rowsByType.group_manager;
            var managerEmails = {};
            for (var j = 0; j < sourceRows.length; j++) {
                var em = (sourceRows[j].group_manager_email || '').replace(/^\s+|\s+$/g, '');
                if (em) managerEmails[em] = true;
            }
            var emailList = [];
            for (var e in managerEmails) { if (managerEmails.hasOwnProperty(e)) emailList.push(e); }
            emailList.sort();

            if (emailList.length === 0) {
                this._noteFallback('catch_all_group_manager_has_no_email', 'catch-all (group manager)', '');
                userId = this.FALLBACK_USER_ID;
            } else {
                if (emailList.length > 1) {
                    this._log('warn', 'this group\'s rotas disagree on group.manager.email [' + emailList.join(', ') + ']; using the first');
                }
                userId = this._resolveUser(emailList[0], emailToId, 'catch-all (group manager)').id;
            }
        } else if (catchAllTypes.hasOwnProperty('individual')) {
            sourceRows = rowsByType.individual;
            var memberEmails = {};
            for (var k = 0; k < sourceRows.length; k++) {
                var mem = (sourceRows[k].catch_all_member_email || '').replace(/^\s+|\s+$/g, '');
                if (mem) memberEmails[mem] = true;
            }
            var memberEmailList = [];
            for (var me in memberEmails) { if (memberEmails.hasOwnProperty(me)) memberEmailList.push(me); }
            memberEmailList.sort();

            if (memberEmailList.length === 0) {
                this._noteFallback('catch_all_individual_has_no_email', 'catch-all (individual)', '');
                userId = this.FALLBACK_USER_ID;
            } else {
                if (memberEmailList.length > 1) {
                    this._log('warn', 'this group\'s rotas disagree on catch_all_member.email [' + memberEmailList.join(', ') + ']; using the first');
                }
                userId = this._resolveUser(memberEmailList[0], emailToId, 'catch-all (individual)').id;
            }
        } else {
            return null; // only 'all' (or something newer/unrecognized) present -- logged above, not built
        }

        return {
            escalation_delay_in_minutes: this._catchAllDelayMinutes(sourceRows),
            targets: [{id: userId, type: 'user_reference'}]
        };
    },

    // ServiceNow scopes a catch-all to the rota it is configured on: the escalation
    // plan is built from whichever rota is in force at that moment, and the
    // catch-all step comes from that rota's own catch_all fields only
    // (OCEscalationPathUtilSNC._getOnCallEscalationDetails -> _getCatchAllDetails ->
    // OnCallRotation.getCatchAllType(escPlan.rotaId)). So when a group's rotas
    // cover different time windows (follow-the-sun), "NA: group_manager, EMEA:
    // none" means the manager is the last-resort step only during NA's window and
    // there is no such step during EMEA's. A plain escalation-rule user target has
    // no time dimension in PagerDuty, so this builds a dedicated schedule instead:
    // one event per catch-all rota, restricted to that rota's own coverage window,
    // with that rota's catch-all person as the sole member. Rotas without a
    // catch-all contribute no event, leaving that time uncovered -- the rule then
    // pages nobody there, matching ServiceNow. Returns null if no rota has one.
    _buildScopedCatchAllRule: function(groupName, rotas, coverageWindows, emailToId, dryRun, collected) {
        var events = [];
        var maxDelay = null;
        var tzName = null;
        for (var i = 0; i < rotas.length; i++) {
            var rotaRow = rotas[i];
            var rule = this._buildCatchAllRule([rotaRow], emailToId);
            if (!rule) continue;
            var rotaTz = this._canonicalizeTimeZone(rotaRow.schedule_time_zone);
            if (tzName === null) tzName = rotaTz;
            var window = coverageWindows[rotaRow.sys_id];
            if (!window) {
                this._log('warn', 'no coverage window for "' + rotaRow.name + '" (' + groupName + ') while building its catch-all; ' +
                    'building the catch-all as always-on for this rota');
                window = this._defaultAlwaysOnWindow(rotaTz, []);
            }
            events.push({
                name: rotaRow.name + ' - catch-all',
                start_time: this._zonedDateTime(window.anchorUtcIso, rotaTz),
                end_time: this._zonedDateTime(this._addSecondsToUtcIso(window.anchorUtcIso, window.durationSeconds), rotaTz),
                effective_since: window.anchorUtcIso,
                recurrence: [this._rruleForWindow(window)],
                assignment_strategy: {
                    type: 'rotating_member_assignment_strategy',
                    shifts_per_member: this._shiftsPerMember(window, 'weekly', 1),
                    members: [{type: 'user_member', user_id: rule.targets[0].id}]
                }
            });
            maxDelay = (maxDelay === null) ? rule.escalation_delay_in_minutes : Math.max(maxDelay, rule.escalation_delay_in_minutes);
        }
        if (events.length === 0) return null;
        var scheduleId = this._upsertScheduleV3(this._syncedName(groupName + ' - catch-all'), tzName, this.SYNCED_DESCRIPTION, events, dryRun, collected);
        return {escalation_delay_in_minutes: maxDelay, targets: [{id: scheduleId, type: 'schedule_v3_reference'}]};
    },

    // catch_all_wait_time is the same glide_duration shape as cmn_rota_roster.
    // time_before_escalation (see _parseDelayMinutes's comment for the format
    // quirk) -- reused here rather than the hardcoded CATCH_ALL_DELAY_MINUTES,
    // which was silently ignoring this field even though ServiceNow's own form
    // always shows it as the configurable delay for the catch-all rule. Falls
    // back to CATCH_ALL_DELAY_MINUTES only when every contributing rota's
    // catch_all_wait_time is blank, and takes the max across rotas when they
    // disagree -- same "don't escalate away from someone too early" reasoning
    // _buildRuleForLevel already applies to time_before_escalation.
    _catchAllDelayMinutes: function(rotaRows) {
        var override = this._delayOverrideMinutes();
        if (override !== null) return override;
        var minutes = null;
        for (var i = 0; i < rotaRows.length; i++) {
            var raw = rotaRows[i].catch_all_wait_time;
            if (!raw) continue;
            var parsed = this._parseDelayMinutes(raw);
            minutes = (minutes === null) ? parsed : Math.max(minutes, parsed);
        }
        return (minutes === null) ? this.CATCH_ALL_DELAY_MINUTES : minutes;
    },

    // ------------------------------------------------------------------------------
    // PAGERDUTY REST HELPERS
    // ------------------------------------------------------------------------------

    _pdGetAllUsers: function() {
        var rest = new x_pd_integration.PagerDuty_REST();
        var users = rest.getAllItemsThrowable('users', function(user) { return user; });
        var emailToId = {};
        for (var i = 0; i < users.length; i++) {
            if (users[i].email) emailToId[users[i].email.toLowerCase().replace(/^\s+|\s+$/g, '')] = users[i].id;
        }
        return emailToId;
    },

    // Escalation policies stay on the classic v2 API (only the schedules they
    // target move to v3 -- see ASSUMPTION 5 in the file header: schedule_v3_
    // reference is accepted as an escalation rule target type right alongside the
    // classic schedule_reference). _findByName here is unchanged from the v2 file
    // and is only used for escalation_policies lookups in this file; schedules use
    // _findScheduleV3ByName below instead, since v3's list endpoint has a different
    // response shape (see that function's comment).
    // alternateNames (optional): fallbacks checked in the same single pass over the
    // list (it's a full re-page of PagerDuty per call, so a second lookup would
    // double the cost) -- only used when nothing matches `name` itself.
    _findByName: function(endpoint, name, alternateNames) {
        var rest = new x_pd_integration.PagerDuty_REST();
        // Does NOT use ?query= -- confirmed live for the v3 schedules endpoint
        // (see _findScheduleV3ByName) that PagerDuty's ?query= parameter silently
        // fails to match names containing the '[' ']' this port's
        // SYNCED_NAME_PREFIX always adds, even though the object is genuinely
        // present. Untested here specifically (this is the classic v2 API, a
        // different, more established surface than v3's schedules endpoint), but
        // the same bracketed naming convention applies to every name this port
        // creates -- including escalation policy names via this function -- so
        // this pages through everything unfiltered instead and relies entirely on
        // the exact-match check below, sidestepping the question rather than
        // risking the same silent-empty-match failure here too.
        //
        // NOTE: previously cached this endpoint's full list across the whole
        // PagerDutySync instance to avoid re-paginating on every lookup -- pulled
        // live 2026-09-22 after it caused a live run to hang. Back to a fresh
        // fetch per call until the caching approach is revisited.
        var found = rest.getAllItemsThrowable(endpoint, function(item) { return item; });
        var matches = [];
        for (var i = 0; i < found.length; i++) {
            if (found[i].name === name) matches.push(found[i]);
        }
        if (matches.length > 1) {
            this._log('warn', 'found ' + matches.length + ' existing ' + endpoint + ' named "' + name + '"; using the first (' +
                matches[0].id + ') and leaving the others as-is');
        }
        if (matches.length) {
            for (var a0 = 0; alternateNames && a0 < alternateNames.length; a0++) {
                for (var f0 = 0; f0 < found.length; f0++) {
                    if (found[f0].name === alternateNames[a0]) {
                        this._log('info', 'note: ' + endpoint + ' "' + alternateNames[a0] + '" (' + found[f0].id + ') also exists alongside "' +
                            name + '" (' + matches[0].id + ') and is being left untouched -- it looks like a stale duplicate');
                    }
                }
            }
            return matches[0];
        }
        for (var a = 0; alternateNames && a < alternateNames.length; a++) {
            for (var f = 0; f < found.length; f++) {
                if (found[f].name === alternateNames[a]) return found[f];
            }
        }
        return null;
    },

    // PagerDuty_REST.getAllItemsThrowable() resolves the response's array key from
    // pathString.split('?')[0] -- fine for a plain v2 path like 'schedules', but
    // wrong for 'v3/schedules' (it would look for responseBody['v3/schedules']
    // instead of the real key, responseBody['schedules'] -- confirmed against the
    // OpenAPI spec's actual response shape). Same offset/limit/more pagination v2
    // uses, just resolving the correct array key explicitly instead of guessing it
    // from the path.
    _pdListAllV3: function(pathString, arrayKey) {
        var rest = new x_pd_integration.PagerDuty_REST();
        var junction = pathString.indexOf('?') === -1 ? '?' : '&';
        var items = [];
        var offset = 0;
        var limit = 100;
        var maxPages = 500;
        for (var page = 0; page < maxPages; page++) {
            var body = rest.getRESTThrowable(pathString + junction + 'limit=' + limit + '&offset=' + offset).data;
            var pageItems = (body && body[arrayKey]) || [];
            items = items.concat(pageItems);
            if (!body || !body.more) break;
            offset = body.offset + body.limit;
        }
        return items;
    },

    // v3/schedules list items are V3ScheduleReference objects -- {id, type, summary,
    // self, html_url} -- with the display name in `summary`, not `name` (confirmed
    // against the OpenAPI spec).
    //
    // Does NOT use v3's ?query= parameter -- confirmed live it doesn't work for
    // names this port actually uses: a schedule named "[ServiceNow Sync v3] Global
    // Wintel CEC Operations - level 100" was confirmed present (visible in an
    // unfiltered list) while ?query=<that exact name> came back with an empty
    // "schedules":[] result. Not a timing issue (the schedule had existed for
    // minutes, confirmed by directly re-testing) -- most likely the `[`/`]` in
    // every name this port creates (see SYNCED_NAME_PREFIX) are being interpreted
    // as search syntax rather than literal characters, though the exact mechanism
    // doesn't matter: this pages through the FULL list instead and relies on the
    // exact-match check below, sidestepping whatever's wrong with ?query= entirely.
    // NOTE: previously cached this list across the whole PagerDutySync instance
    // to avoid re-paginating v3/schedules on every lookup -- pulled live
    // 2026-09-22 after it caused a live run to hang. Back to a fresh fetch per
    // call until the caching approach is revisited.
    _findScheduleV3ByName: function(name) {
        var found = this._pdListAllV3('v3/schedules', 'schedules');
        var matches = [];
        for (var i = 0; i < found.length; i++) {
            if (found[i].summary === name) matches.push(found[i]);
        }
        if (matches.length > 1) {
            this._log('warn', 'found ' + matches.length + ' existing v3 schedules named "' + name + '"; using the first (' +
                matches[0].id + ') and leaving the others as-is');
        }
        return matches.length ? matches[0] : null;
    },

    _nextPlaceholderId: function(kind) {
        this._placeholderCounter[kind] = (this._placeholderCounter[kind] || 0) + 1;
        return kind + '-' + this._placeholderCounter[kind];
    },

    // Applied to every top-level schedule/escalation_policy name this port writes
    // (not to event names, which aren't top-level PagerDuty objects and aren't what
    // someone scanning PagerDuty's schedule/EP list is looking at) -- see
    // SYNCED_NAME_PREFIX in initialize().
    _syncedName: function(name) {
        return this.SYNCED_NAME_PREFIX + name;
    },

    // Upserts one v3 schedule by name, with one rotation per event in `events`
    // (already-built Event request objects). Every sync ENDS every active event the
    // schedule has and creates a replacement per desired event, rather than diffing
    // and PUTting existing ones in place -- see ASSUMPTION 3 in the file header for
    // why (in short: v3 only allows changing effective_until on an already-"active"
    // event via PUT, so a plain update can't reliably apply roster/shape changes
    // once an event has started). Ending instead of deleting preserves the schedule's
    // past; see the comment inside for what was confirmed live. This is the v3 analog
    // of the v2 file's _upsertSchedule, which did one PUT replacing the whole
    // schedule_layers array in place -- not possible here since schedule/rotation/
    // event are separate resources with their own endpoints, not one atomic replace.
    _upsertScheduleV3: function(name, tzName, description, events, dryRun, collected) {
        var existing = this._findScheduleV3ByName(name);
        var action = existing ? 'update' : 'create';
        collected.schedules.push({
            action: action,
            id: existing ? existing.id : null,
            payload: {schedule: {name: name, time_zone: tzName, description: description}, events: events}
        });

        var desiredOverrides = this._desiredOverrides(name, events);

        if (dryRun) {
            for (var dov = 0; dov < desiredOverrides.length; dov++) {
                collected.overrides.push({schedule: name, event: desiredOverrides[dov].eventName, start_time: desiredOverrides[dov].startIso,
                    end_time: desiredOverrides[dov].endIso, user_id: desiredOverrides[dov].userId, snow_span: desiredOverrides[dov].spanSysId});
            }
            if (existing) {
                this._log('info', '  [dry run] would UPDATE v3 schedule "' + name + '" (' + existing.id + ') with ' + events.length + ' event(s)' +
                    (desiredOverrides.length ? ' and ' + desiredOverrides.length + ' coverage override(s)' : ''));
                return existing.id;
            }
            this._log('info', '  [dry run] would CREATE v3 schedule "' + name + '" with ' + events.length + ' event(s)' +
                (desiredOverrides.length ? ' and ' + desiredOverrides.length + ' coverage override(s)' : ''));
            return this._nextPlaceholderId('schedule');
        }

        var rest = new x_pd_integration.PagerDuty_REST();
        var scheduleId;
        if (existing) {
            scheduleId = existing.id;
            this._log('info', 'updating v3 schedule "' + name + '" -> ' + scheduleId);
        } else {
            var createResult = this._v3WriteOrThrow(rest, 'post', 'v3/schedules', {
                schedule: {name: name, time_zone: tzName, description: description}
            }).data;
            scheduleId = createResult.schedule.id;
            this._log('info', 'created v3 schedule "' + name + '" -> ' + scheduleId);
        }

        // v3 rotations are the analog of v2 schedule LAYERS, not a container that
        // can hold several independent shift patterns at once. Confirmed live:
        // creating a second always-on event in a shared rotation was rejected --
        // "Event with id ... overlaps with this event" (error code 2001) -- even
        // though the two events' own day/time patterns don't conflict. The overlap
        // check is on the event's effective_since/effective_until window, not on
        // recurrence shape. So this schedule needs one rotation PER logical event
        // (one per roster row, alternating group, or every_member group).
        //
        // Every sync replaces EVERY event, but ENDS the old ones instead of deleting
        // them, so the schedule keeps its past: an ended event stops producing shifts
        // from the moment it ends and keeps the ones it already produced. Existing
        // rotations are not matched to desired events by event name to decide what to
        // keep -- there is nothing to keep, since an active event can't be edited
        // anyway -- so a typo, a rename or a duplicate name can't strand a layer. The
        // name is only a preference when picking which freed rotation a new event
        // reuses (so a rotation's overrides stay with the same layer).
        //
        // Confirmed live against PagerDuty (dev domain, 2026-10):
        //   - PUT .../events/{id} with effective_until ends an active event. PagerDuty
        //     stores the time it processed the call if the value sent is already in
        //     the past, so "end now" is just sending now -- there is no window where
        //     old and new events both produce shifts. The PUT body must be the event
        //     as GET returns it (effective_since differs by a second between the POST
        //     response and the stored value, which PagerDuty rejects as a change), and
        //     effective_until must be after effective_since.
        //   - Once the old event has ended, a replacement event can be POSTed into the
        //     SAME rotation, so rotations are reused instead of piling up; a rotation
        //     held 57 consecutive ended events with no error, and 45 rotations on one
        //     schedule. Ended events drop out of GET v3/schedules/{id} after a short
        //     delay (a direct GET of the rotation still lists them).
        //   - effective_since on any new event is clamped to the time it was created.
        //   - GET v3/schedules/{id} lists EMPTY rotations. They have no history to
        //     preserve, so any surplus ones are deleted -- they are the leaked layers
        //     this replaced name matching to catch.
        //   - Deleting a rotation does NOT delete its overrides; they are orphaned and
        //     then can never be deleted (404 "Rotation Not Found"). So a rotation's
        //     upcoming overrides are deleted BEFORE the rotation is. An override on a
        //     rotation whose events have all ended CAN still be deleted.
        var now = new GlideDateTime();
        var nowIso = now.getValue().replace(' ', 'T') + 'Z';
        var existingRotations = existing
            ? (rest.getRESTThrowable('v3/schedules/' + scheduleId).data.schedule.rotations || [])
            : [];

        // Split what is there into events to end and rotations free to reuse. An
        // event is active unless its effective_until is already in the past.
        var eventsToEnd = [];
        var slots = [];
        var emptyRotationCount = 0;
        for (var er = 0; er < existingRotations.length; er++) {
            var rotationEvents = existingRotations[er].events || [];
            var firstActiveName = null;
            for (var re = 0; re < rotationEvents.length; re++) {
                var untilValue = rotationEvents[re].effective_until;
                if (untilValue && untilValue <= nowIso) continue;
                if (firstActiveName === null) firstActiveName = rotationEvents[re].name;
                eventsToEnd.push({rotationId: existingRotations[er].id, event: rotationEvents[re]});
            }
            if (!rotationEvents.length) emptyRotationCount++;
            slots.push({rotationId: existingRotations[er].id, name: firstActiveName, empty: !rotationEvents.length, used: false});
        }

        if (existing) {
            this._log('info', '  "' + name + '": found ' + existingRotations.length + ' existing rotation(s) (' + emptyRotationCount +
                ' empty) with ' + eventsToEnd.length + ' active event(s); ending them and creating ' + events.length + ' event(s)');
        }

        // Ended, not deleted: keeps the past. A failed end falls back to deleting that
        // one event rather than leaving a stale layer producing shifts.
        var endedCount = 0, endFallbackDeletes = 0;
        for (var te = 0; te < eventsToEnd.length; te++) {
            if (this._v3EndEvent(rest, scheduleId, eventsToEnd[te].rotationId, eventsToEnd[te].event, nowIso)) {
                endedCount++;
            } else {
                this._log('warn', 'PagerDutySync: could not end event "' + eventsToEnd[te].event.name + '" (' + eventsToEnd[te].event.id +
                    ') on "' + name + '"; deleting it instead (its past shifts are lost)');
                this._v3DeleteIfPresent(rest, 'v3/schedules/' + scheduleId + '/rotations/' + eventsToEnd[te].rotationId + '/events/' + eventsToEnd[te].event.id);
                endFallbackDeletes++;
            }
        }

        // Every active event on this schedule has now been ended, so nothing on it
        // should be on call from here on. PagerDuty sometimes keeps an ended event on
        // call anyway; the only fix is deleting its rotation, which must happen before
        // rotations are picked for reuse below.
        var deletedRotationIds = existing ? this._removeStillOnCallRotations(rest, scheduleId, name, eventsToEnd.length > 0) : {};
        for (var dr = 0; dr < slots.length; dr++) {
            if (deletedRotationIds.hasOwnProperty(slots[dr].rotationId)) { slots[dr].used = true; slots[dr].deleted = true; }
        }

        // Pair each desired event with a rotation to reuse: same event name first,
        // then any free one; whatever is left over gets a new rotation.
        var slotForEvent = [];
        for (var pk = 0; pk < events.length; pk++) {
            slotForEvent[pk] = null;
            for (var ps = 0; ps < slots.length; ps++) {
                if (!slots[ps].used && slots[ps].name === events[pk].name) { slots[ps].used = true; slotForEvent[pk] = slots[ps]; break; }
            }
        }
        for (var pk2 = 0; pk2 < events.length; pk2++) {
            if (slotForEvent[pk2]) continue;
            for (var ps2 = 0; ps2 < slots.length; ps2++) {
                if (!slots[ps2].used) { slots[ps2].used = true; slotForEvent[pk2] = slots[ps2]; break; }
            }
        }

        // Surplus empty rotations are leaked layers with no history: delete them,
        // upcoming overrides first (see above).
        var surplusEmptyIds = [];
        for (var sx = 0; sx < slots.length; sx++) {
            if (!slots[sx].used && slots[sx].empty) surplusEmptyIds.push(slots[sx].rotationId);
        }
        if (surplusEmptyIds.length) {
            this._deleteUpcomingOverridesOnRotations(rest, scheduleId, name, surplusEmptyIds, nowIso);
            for (var sd = 0; sd < surplusEmptyIds.length; sd++) {
                this._v3DeleteIfPresent(rest, 'v3/schedules/' + scheduleId + '/rotations/' + surplusEmptyIds[sd]);
            }
            this._log('info', '  removed ' + surplusEmptyIds.length + ' surplus empty rotation(s) from "' + name + '"');
        }

        var rotationIdByEventName = {};
        var reusedCount = 0, newRotationCount = 0;
        for (var k = 0; k < events.length; k++) {
            var desiredEvent = events[k];
            var rotationId;
            if (slotForEvent[k]) {
                rotationId = slotForEvent[k].rotationId;
                reusedCount++;
            } else {
                rotationId = this._v3WriteOrThrow(rest, 'post', 'v3/schedules/' + scheduleId + '/rotations', {}).data.rotation.id;
                newRotationCount++;
            }
            this._v3WriteOrThrow(rest, 'post', 'v3/schedules/' + scheduleId + '/rotations/' + rotationId + '/events', {event: desiredEvent});
            rotationIdByEventName[desiredEvent.name] = rotationId;
            this._log('info', '  created event "' + desiredEvent.name + '" on schedule "' + name + '"');
        }
        this._log('info', '  "' + name + '": ended ' + endedCount + ' event(s)' + (endFallbackDeletes ? ' (' + endFallbackDeletes + ' deleted instead)' : '') +
            ', created ' + events.length + ' event(s) (' + reusedCount + ' in reused rotation(s), ' + newRotationCount + ' in new rotation(s))');

        // Coverage overrides go on last: they hang off a rotation id, and the delete/
        // recreate of each event above may have removed or truncated old ones. A
        // failure here must not abort the sync (the escalation policy that targets
        // this schedule is still to be written), so it is logged and swallowed.
        try {
            this._reconcileOverrides(rest, scheduleId, name, desiredOverrides, rotationIdByEventName, now);
        } catch (overrideError) {
            this._log('error', 'PagerDutySync: could not reconcile coverage overrides on "' + name + '" (' + scheduleId + '): ' + overrideError);
        }

        return scheduleId;
    },

    // ------------------------------------------------------------------------------
    // COVERAGE OVERRIDES (roster_schedule_span type=on_call -> v3 overrides)
    // ------------------------------------------------------------------------------
    // ServiceNow's "Provide coverage" stores a one-off roster_schedule_span
    // (type=on_call, roster + user set) on the covering user's own schedule. The
    // on-call resolver (OnCallRotationSNC._checkForOverrideMemberByRoster) treats it
    // as an OVERRIDE: while the span is active, that user replaces whoever the
    // roster's rotation says is on call, whether or not they are a roster member.
    // That is exactly a v3 override on the rotation built for that roster
    // (POST v3/schedules/{id}/overrides, keyed by rotation_id) -- confirmed live that
    // it replaces the scheduled person during the overlap with that rotation's
    // shifts and has no effect outside them.
    //
    // Not covered: time_off spans (SN skips a person who is off and pages the NEXT
    // member in roster order instead), repeating coverage spans, spans with no
    // roster (group-wide fallback), and rosters folded into a simultaneous
    // (every_member) event, where an override would have to name which member it
    // replaces. Each of those is logged, not silently dropped.

    _loadRosterOverrides: function(groupName, snow, asOf) {
        var byRoster = {};
        var groupWideCount = 0, repeatingCount = 0, noUserCount = 0;
        try {
            var spanGr = new GlideRecord('roster_schedule_span');
            spanGr.addQuery('group.name', groupName);
            spanGr.addQuery('type', 'on_call');
            spanGr.query();
            while (spanGr.next()) {
                var startNormalized = this._parseScheduleDateTime(spanGr.getValue('start_date_time'));
                var endNormalized = this._parseScheduleDateTime(spanGr.getValue('end_date_time'));
                if (!startNormalized || !endNormalized) continue;
                if (new GlideDateTime(endNormalized).compareTo(asOf) <= 0) continue; // already over
                var rosterSysId = spanGr.roster.toString();
                if (!rosterSysId) { groupWideCount++; continue; }
                if (!snow.rosterBySysId.hasOwnProperty(rosterSysId)) continue;
                var repeatType = spanGr.getValue('repeat_type') || '';
                if (repeatType) { repeatingCount++; continue; }
                var userEmail = spanGr.user.email ? spanGr.user.email.toString() : '';
                if (!userEmail) { noUserCount++; continue; }
                byRoster[rosterSysId] = byRoster[rosterSysId] || [];
                byRoster[rosterSysId].push({
                    sys_id: spanGr.getUniqueValue(),
                    startIso: startNormalized.replace(' ', 'T') + 'Z',
                    endIso: endNormalized.replace(' ', 'T') + 'Z',
                    userEmail: userEmail,
                    userName: spanGr.user.name ? spanGr.user.name.toString() : userEmail
                });
            }
        } catch (loadError) {
            this._log('warn', 'PagerDutySync: could not read roster_schedule_span for "' + groupName + '" (' + loadError +
                '); coverage shifts will not be synced this run');
            return {};
        }
        var loadedRosters = 0, loadedSpans = 0;
        for (var lr in byRoster) { if (byRoster.hasOwnProperty(lr)) { loadedRosters++; loadedSpans += byRoster[lr].length; } }
        this._log('info', 'PagerDutySync: "' + groupName + '": ' + loadedSpans + ' current/future one-off coverage span(s) on ' + loadedRosters +
            ' roster(s) will be synced as PagerDuty overrides');
        if (groupWideCount) this._log('warn', 'PagerDutySync: "' + groupName + '" has ' + groupWideCount + ' current/future coverage span(s) ' +
            'with no roster (group-wide); not synced to PagerDuty');
        if (repeatingCount) this._log('warn', 'PagerDutySync: "' + groupName + '" has ' + repeatingCount + ' current/future REPEATING coverage ' +
            'span(s); only one-off coverage is synced, these are not');
        if (noUserCount) this._log('warn', 'PagerDutySync: "' + groupName + '" has ' + noUserCount + ' current/future coverage span(s) with no ' +
            'resolvable user; not synced to PagerDuty');
        return byRoster;
    },

    _registerEventRosters: function(eventName, rosterIds, kind) {
        this._eventRosters = this._eventRosters || {};
        this._eventRosters[eventName] = {rosterIds: rosterIds, kind: kind};
    },

    _desiredOverrides: function(scheduleName, events) {
        var out = [];
        var byRoster = this._rosterOverrides || {};
        var emailToId = this._emailToIdCache || {};
        this._appliedOverrideRosters = this._appliedOverrideRosters || {};
        for (var e = 0; e < events.length; e++) {
            var registration = (this._eventRosters || {})[events[e].name];
            if (!registration) continue;
            for (var r = 0; r < registration.rosterIds.length; r++) {
                var rosterSysId = registration.rosterIds[r];
                var spans = byRoster[rosterSysId];
                if (!spans) continue;
                if (registration.kind === 'every_member') continue; // reported by _warnUnappliedOverrides
                this._appliedOverrideRosters[rosterSysId] = true;
                for (var s = 0; s < spans.length; s++) {
                    var resolved = this._resolveUser(spans[s].userEmail, emailToId);
                    if (!resolved.matched) {
                        this._log('warn', 'PagerDutySync: coverage span ' + spans[s].sys_id + ' (' + spans[s].userName + ', ' + spans[s].startIso +
                            ' to ' + spans[s].endIso + ') on "' + scheduleName + '" skipped: no PagerDuty user with email ' + spans[s].userEmail);
                        continue;
                    }
                    out.push({eventName: events[e].name, startIso: spans[s].startIso, endIso: spans[s].endIso,
                        userId: resolved.id, spanSysId: spans[s].sys_id, userName: spans[s].userName});
                }
            }
        }
        return out;
    },

    _warnUnappliedOverrides: function(groupName, snow) {
        var byRoster = this._rosterOverrides || {};
        for (var rosterSysId in byRoster) {
            if (!byRoster.hasOwnProperty(rosterSysId) || this._appliedOverrideRosters[rosterSysId]) continue;
            var rosterRow = snow.rosterBySysId[rosterSysId];
            this._log('warn', 'PagerDutySync: ' + byRoster[rosterSysId].length + ' coverage span(s) on "' + groupName + '" roster "' +
                (rosterRow ? rosterRow.name : rosterSysId) + '" were not synced -- that roster has no rotation of its own in ' +
                'PagerDuty (single named person, or folded into a simultaneous multi-roster event)');
        }
    },

    // Makes the not-yet-finished v3 overrides on a schedule equal the desired set:
    // deletes any that ServiceNow no longer has, creates any that are missing.
    // Anyone who adds an override by hand in PagerDuty on a synced schedule loses it
    // on the next sync -- same "this sync owns the schedule" rule as the rotations.
    // Overrides that already ended are left alone (PagerDuty won't delete those, and
    // deleting one that is mid-flight only truncates it to now).
    //
    // "now" is read fresh here, not taken from the start of the sync: earlier steps of the
    // same run (_deleteUpcomingOverridesOnRotations) cut in-progress overrides short, and
    // their new end_time is later than a "now" taken before that. A stale "now" lists them
    // as unfinished and tries to delete them again (see _v3DeleteIfPresent, code 4004).
    //
    // An override already in progress is matched without its start time: PagerDuty stores
    // the time it was created, not the start sent (confirmed live: 22:38 sent, 00:38 stored),
    // so the start from ServiceNow never matches it and it would be cut short and re-created
    // on every sync.
    //
    // One failed delete is logged and skipped; it must not stop the creates below, which is
    // how a single stale override used to cost the whole schedule its coverage.
    _reconcileOverrides: function(rest, scheduleId, scheduleName, desired, rotationIdByEventName, asOf) {
        var nowIso = new GlideDateTime().getValue().replace(' ', 'T') + 'Z';
        var untilIso = this._addSecondsToUtcIso(nowIso, 730 * 86400);
        var overrideKey = function(rotationId, startIso, endIso, userId) {
            return [rotationId, startIso <= nowIso ? 'in-progress' : startIso, endIso, userId].join('|');
        };
        var wanted = {};
        var toCreate = [];
        for (var d = 0; d < desired.length; d++) {
            var rotationId = rotationIdByEventName[desired[d].eventName];
            if (!rotationId) continue;
            if (desired[d].endIso > untilIso) untilIso = this._addSecondsToUtcIso(desired[d].endIso, 86400);
            var key = overrideKey(rotationId, desired[d].startIso, desired[d].endIso, desired[d].userId);
            wanted[key] = true;
            toCreate.push({key: key, body: {
                start_time: desired[d].startIso, end_time: desired[d].endIso, rotation_id: rotationId,
                overriding_member: {type: 'user_member', user_id: desired[d].userId}
            }, info: desired[d]});
        }

        var listing = rest.getRESTThrowable('v3/schedules/' + scheduleId + '/overrides?since=' + nowIso + '&until=' + untilIso).data;
        var existingOverrides = (listing && listing.overrides) || [];
        var have = {};
        var deleted = 0, created = 0;
        for (var x = 0; x < existingOverrides.length; x++) {
            var ov = existingOverrides[x];
            if (ov.end_time <= nowIso) continue; // already finished
            var ovKey = overrideKey(ov.rotation_id, ov.start_time, ov.end_time, ov.overriding_member ? ov.overriding_member.user_id : '');
            if (wanted.hasOwnProperty(ovKey) && !have.hasOwnProperty(ovKey)) {
                have[ovKey] = true;
                continue;
            }
            // An override orphaned by an earlier run's deleted rotation 404s here and
            // can never be removed; skip it rather than abort creating the real ones.
            try {
                if (this._v3DeleteIfPresent(rest, 'v3/schedules/' + scheduleId + '/overrides/' + ov.id)) deleted++;
            } catch (deleteError) {
                this._log('warn', 'PagerDutySync: could not delete override ' + ov.id + ' on "' + scheduleName + '" (' + deleteError +
                    '); carrying on with the rest');
            }
        }

        var bodies = [];
        for (var c = 0; c < toCreate.length; c++) {
            if (have.hasOwnProperty(toCreate[c].key)) continue;
            bodies.push(toCreate[c].body);
            this._log('info', '  coverage override on "' + scheduleName + '": ' + toCreate[c].info.userName + ' covers "' +
                toCreate[c].info.eventName + '" ' + toCreate[c].info.startIso + ' to ' + toCreate[c].info.endIso +
                ' (ServiceNow span ' + toCreate[c].info.spanSysId + ')');
        }
        if (bodies.length) {
            this._v3WriteOrThrow(rest, 'post', 'v3/schedules/' + scheduleId + '/overrides', {overrides: bodies});
            created = bodies.length;
        }
        if (deleted || created) {
            this._log('info', '  coverage overrides on "' + scheduleName + '": ' + created + ' created, ' + deleted + ' removed');
        }
    },

    // DELETE that treats 404 as "already gone" (returns false) instead of retrying
    // and throwing the way _v3WriteOrThrow does for a just-created resource. Any
    // other failure is logged and thrown as usual.
    _v3DeleteIfPresent: function(rest, endpoint) {
        var response = rest.deleteREST(endpoint);
        if (!response.haveError()) return true;
        if (response.getStatusCode() === 404) return false;
        // Deleting an override that is in progress doesn't remove it: PagerDuty cuts its
        // end_time to now. Deleting it a second time (it is still listed for a while, and
        // a listing taken from an earlier "now" doesn't filter it out) gets 400 with code
        // 4004 "Override Has Ended". Confirmed live (dev domain, 2026-12): treating that as
        // a failure aborted override reconciliation before any override was re-created,
        // so every other sync dropped the in-progress coverage (Global Unix CEC
        // Operations, Dec 9: Maron's APAC cover lost, Jan Erich paged instead).
        if (response.getStatusCode() === 400 && this._v3ErrorCode(response) === 4004) return false;
        this._log('error', 'PagerDutySync: v3 DELETE ' + endpoint + ' failed -- status ' + response.getStatusCode() +
            ', body: ' + response.getBody());
        throw new Error('v3 DELETE ' + endpoint + ' failed (status ' + response.getStatusCode() + '): ' + response.getBody());
    },

    // The numeric error.code from a v3 error body ({"error":{"code":4004,...}}), or null.
    _v3ErrorCode: function(response) {
        try {
            var parsed = JSON.parse(response.getBody() || '{}');
            return parsed && parsed.error && typeof parsed.error.code === 'number' ? parsed.error.code : null;
        } catch (e) {
            return null;
        }
    },

    // Ends an active event at `nowIso` by PUTting it back with effective_until set,
    // which keeps everything it already produced (see _upsertScheduleV3). The body is
    // the event exactly as read from PagerDuty minus its read-only fields -- PagerDuty
    // rejects effective_since as "cannot be modified" if it differs even by a second.
    // effective_until must be after effective_since, so an event created this very
    // second is ended one second after it started. Returns false instead of throwing
    // so the caller can fall back.
    _v3EndEvent: function(rest, scheduleId, rotationId, event, nowIso) {
        var body = {};
        for (var key in event) {
            if (event.hasOwnProperty(key) && key !== 'id' && key !== 'self' && key !== 'html_url' && key !== 'type') body[key] = event[key];
        }
        var untilIso = nowIso;
        if (event.effective_since && untilIso <= event.effective_since) {
            untilIso = this._addSecondsToUtcIso(event.effective_since, 1);
        }
        body.effective_until = untilIso;
        var response = rest.putREST('v3/schedules/' + scheduleId + '/rotations/' + rotationId + '/events/' + event.id, {event: body});
        if (!response.haveError()) return true;
        this._log('warn', 'PagerDutySync: v3 PUT to end event ' + event.id + ' failed -- status ' + response.getStatusCode() + ', body: ' + response.getBody());
        return false;
    },

    // Deletes every rotation on the schedule that PagerDuty still has on call even
    // though all of its events have ended, and returns their ids ({id: true}).
    // Called by _upsertScheduleV3 right after it has ended every active event, when
    // nothing on the schedule should be on call at all.
    //
    // Confirmed live (dev domain, 2026-11, 39 events over 3 runs): about 30% of
    // events ended with PUT effective_until stay in GET /oncalls -- the data paging
    // uses -- every day from the moment they were created, even though GET of the
    // event shows effective_until in the past. Nothing about the event predicted it
    // (members, strategy, inside/outside a shift, effective_until sent in the past
    // or the future). final_schedule is NOT a reliable signal: it showed some of
    // these shifts and hid others that /oncalls still listed. An ended event can't
    // be deleted (2004 "effective_until in the past"); deleting its ROTATION clears
    // it from both /oncalls and final_schedule. That loses the rotation's history,
    // which beats paging someone from a stale layer.
    //
    // A stray /oncalls entry is matched to rotations by user: every fully-ended
    // rotation with that user among its events' members is deleted (a person on two
    // regions' rotations can cost a clean rotation its history too). /oncalls only
    // reports a schedule an escalation policy targets, so this finds nothing the
    // first time a schedule is created -- which is also the only time there is
    // nothing to end. Rotations whose events ended in an EARLIER run are checked
    // too (GET .../rotations lists them; GET of the schedule drops them after a
    // while), so leftovers from before this check existed get cleaned up as well.
    // Never throws: a failure here is logged and the sync carries on.
    _removeStillOnCallRotations: function(rest, scheduleId, scheduleName, justEndedSomething) {
        var deleted = {};
        try {
            if (justEndedSomething) this._busyWaitMs(this.STILL_ON_CALL_WAIT_MS);
            var checkIso = new GlideDateTime().getValue().replace(' ', 'T') + 'Z';
            var rotations = this._pdListAllV3('v3/schedules/' + scheduleId + '/rotations', 'rotations');
            var endedRotationsByUser = {};
            var eventNamesByRotation = {};
            for (var r = 0; r < rotations.length; r++) {
                var rotationEvents = rotations[r].events || [];
                if (!rotationEvents.length) continue;
                var anyActive = false;
                for (var e = 0; e < rotationEvents.length; e++) {
                    var until = rotationEvents[e].effective_until;
                    if (!until || until > checkIso) { anyActive = true; break; }
                }
                if (anyActive) continue;
                var names = {};
                for (var e2 = 0; e2 < rotationEvents.length; e2++) {
                    names[rotationEvents[e2].name] = true;
                    var members = (rotationEvents[e2].assignment_strategy && rotationEvents[e2].assignment_strategy.members) || [];
                    for (var m = 0; m < members.length; m++) {
                        var userId = members[m].user_id;
                        if (!userId) continue;
                        endedRotationsByUser[userId] = endedRotationsByUser[userId] || {};
                        endedRotationsByUser[userId][rotations[r].id] = true;
                    }
                }
                var nameList = [];
                for (var nm in names) { if (names.hasOwnProperty(nm)) nameList.push(nm); }
                eventNamesByRotation[rotations[r].id] = nameList;
            }
            var anyEnded = false;
            for (var rid in eventNamesByRotation) { if (eventNamesByRotation.hasOwnProperty(rid)) { anyEnded = true; break; } }
            if (!anyEnded) return deleted;

            var untilIso = this._addSecondsToUtcIso(checkIso, this.STILL_ON_CALL_LOOKAHEAD_DAYS * 86400);
            var oncalls = this._pdListAllV3('oncalls?schedule_ids%5B%5D=' + scheduleId + '&since=' + checkIso + '&until=' + untilIso, 'oncalls');
            var strayUsers = {};
            for (var o = 0; o < oncalls.length; o++) {
                var oncallUser = oncalls[o].user && oncalls[o].user.id;
                if (oncallUser && endedRotationsByUser.hasOwnProperty(oncallUser)) strayUsers[oncallUser] = true;
            }
            var toDelete = [];
            for (var su in strayUsers) {
                if (!strayUsers.hasOwnProperty(su)) continue;
                for (var rotId in endedRotationsByUser[su]) {
                    if (endedRotationsByUser[su].hasOwnProperty(rotId) && !deleted.hasOwnProperty(rotId)) { deleted[rotId] = true; toDelete.push(rotId); }
                }
            }
            if (!toDelete.length) return deleted;

            this._deleteUpcomingOverridesOnRotations(rest, scheduleId, scheduleName, toDelete, checkIso);
            for (var d = 0; d < toDelete.length; d++) {
                var users = [];
                for (var u in strayUsers) {
                    if (strayUsers.hasOwnProperty(u) && endedRotationsByUser[u][toDelete[d]]) users.push(u);
                }
                this._logEvent('warn', 'ended_event_still_on_call', {schedule: scheduleName, rotation: toDelete[d],
                    events: eventNamesByRotation[toDelete[d]].join(', '), on_call_users: users.join(',')},
                    'PagerDuty still has this ended event on call; deleting its rotation (its past shifts are lost)');
                this._v3DeleteIfPresent(rest, 'v3/schedules/' + scheduleId + '/rotations/' + toDelete[d]);
            }
        } catch (checkError) {
            this._log('warn', 'PagerDutySync: could not check "' + scheduleName + '" for ended events PagerDuty still has on call (' +
                checkError + '); carrying on without that check');
        }
        return deleted;
    },

    // Deletes the not-yet-finished overrides that belong to the given rotations. Must
    // run BEFORE those rotations are deleted: PagerDuty keeps an override after its
    // rotation is deleted but then refuses to delete it (404 "Rotation Not Found").
    _deleteUpcomingOverridesOnRotations: function(rest, scheduleId, scheduleName, rotationIds, nowIso) {
        var untilIso = this._addSecondsToUtcIso(nowIso, 730 * 86400);
        var listing = rest.getRESTThrowable('v3/schedules/' + scheduleId + '/overrides?since=' + nowIso + '&until=' + untilIso).data;
        var existingOverrides = (listing && listing.overrides) || [];
        var wantedRotation = {};
        for (var w = 0; w < rotationIds.length; w++) wantedRotation[rotationIds[w]] = true;
        var deleted = 0;
        for (var x = 0; x < existingOverrides.length; x++) {
            if (existingOverrides[x].end_time <= nowIso || !wantedRotation.hasOwnProperty(existingOverrides[x].rotation_id)) continue;
            if (this._v3DeleteIfPresent(rest, 'v3/schedules/' + scheduleId + '/overrides/' + existingOverrides[x].id)) deleted++;
        }
        if (deleted) {
            this._log('info', '  removed ' + deleted + ' override(s) on "' + scheduleName + '" ahead of deleting their rotation(s)');
        }
    },

    // PagerDuty_REST's own *RESTThrowable() methods extract error detail via
    // extractPagerDutyErrorResponse(), which assumes error.errors is always an
    // ARRAY (matching the v2 API's error shape, {"error":{"errors":["msg"],...}}).
    // Confirmed live this breaks for v3's error shape, where error.errors is an
    // OBJECT keyed by field name (e.g. {"error":{"errors":{"effective_until":
    // ["..."]},...}}) -- errors.length is undefined on a plain object, so that
    // branch never fires, and the real reason is silently dropped in favor of the
    // generic "Method failed: (...) with code: N" wrapper message. Can't fix
    // extractPagerDutyErrorResponse itself (it's part of the officially-installed
    // app, not this port), so this calls the non-throwing REST method directly and
    // logs the full raw response body via gs.error before throwing, for every v3
    // write call -- so a v3 failure's actual reason always ends up in the logs.
    // attempt is 1-based and only used internally for the retry below -- omit it
    // when calling this.
    _v3WriteOrThrow: function(rest, verb, endpoint, body, attempt) {
        attempt = attempt || 1;
        var response = rest[verb + 'REST'](endpoint, body);
        if (response.haveError()) {
            // Immediately using an id a schedule/rotation CREATE just returned
            // occasionally 404s -- confirmed live: a rotation POST against a
            // schedule id returned moments earlier by a successful schedule
            // CREATE got "Schedule Not Found." The id is definitely right (it's
            // the exact one just returned); this looks like backend replication
            // lag between the write and whatever the child-resource endpoints
            // read from, not a logic error here. Retries a few times with a
            // short pause for any 404 before giving up -- gs.sleep() is
            // disallowed in this scoped app (confirmed via function fencing,
            // same family as gs.dateDiff/session.setTimeZoneName; its documented
            // workaround needs a separate GLOBAL-scope Script Include this port
            // doesn't have), so the pause is a bounded busy-wait instead (see
            // _busyWaitMs).
            if (response.getStatusCode() === 404 && attempt < 5) {
                this._log('warn', 'PagerDutySync: v3 ' + verb.toUpperCase() + ' ' + endpoint + ' got 404 (attempt ' +
                    attempt + '/5) -- likely a just-created resource not visible yet; retrying shortly');
                this._busyWaitMs(400);
                return this._v3WriteOrThrow(rest, verb, endpoint, body, attempt + 1);
            }
            this._log('error', 'PagerDutySync: v3 ' + verb.toUpperCase() + ' ' + endpoint + ' failed -- status ' +
                response.getStatusCode() + ', body: ' + response.getBody());
            throw new Error('v3 ' + verb.toUpperCase() + ' ' + endpoint + ' failed (status ' +
                response.getStatusCode() + '): ' + response.getBody());
        }
        var parsed = response.getBody() ? JSON.parse(response.getBody()) : null;
        return {status: response.getStatusCode(), data: parsed};
    },

    _busyWaitMs: function(ms) {
        var start = new GlideDateTime().getNumericValue();
        while ((new GlideDateTime().getNumericValue() - start) < ms) {
            // deliberately busy -- see _v3WriteOrThrow's comment for why there's
            // no real sleep available in this scoped app.
        }
    },

    // Escalation policies are unchanged from the v2 file -- still the classic v2
    // API. Only the `type` on schedule targets differs (schedule_v3_reference vs
    // schedule_reference), which callers set when they build a rule's targets.
    _upsertEscalationPolicy: function(payload, dryRun, collected) {
        var name = payload.escalation_policy.name;
        // Policies created before the suffix was dropped are named "<name> (NEEDS
        // REVIEW)". Adopt (and, via the PUT below, rename) one of those rather than
        // creating a duplicate -- but only when no policy already has the plain
        // name, which always wins (see _findByName).
        var legacyName = name + ' (NEEDS REVIEW)';
        var existing = this._findByName('escalation_policies', name, [legacyName]);
        if (existing && existing.name === legacyName) {
            this._log('info', 'adopting existing policy "' + legacyName + '" (' + existing.id + ') as "' + name + '" -- renaming it in place');
        }
        var action = existing ? 'update' : 'create';
        collected.escalation_policies.push({action: action, id: existing ? existing.id : null, payload: payload});

        if (dryRun) {
            if (existing) {
                this._log('info', '[dry run] would UPDATE escalation policy "' + name + '" (' + existing.id + ')');
                return existing.id;
            }
            this._log('info', '[dry run] would CREATE escalation policy "' + name + '"');
            return this._nextPlaceholderId('escalation_policy');
        }

        var rest = new x_pd_integration.PagerDuty_REST();
        var result;
        if (existing) {
            result = rest.putRESTThrowable('escalation_policies/' + existing.id, payload).data;
            this._log('info', 'updated escalation policy "' + name + '" -> ' + result.escalation_policy.id);
        } else {
            result = rest.postRESTThrowable('escalation_policies', payload).data;
            this._log('info', 'created escalation policy "' + name + '" -> ' + result.escalation_policy.id);
        }
        return result.escalation_policy.id;
    },

    // ------------------------------------------------------------------------------
    // ESCALATION RULE BUILDERS
    // ------------------------------------------------------------------------------

    _buildEscalationRule: function(rosterRow, rotaRow, snow, asOf, emailToId, dryRun, collected) {
        var memberRows = snow.membersByRosterSysId[rosterRow.sys_id] || [];
        if (!this._anyRosterHasActiveMembers([rosterRow], snow, asOf)) {
            this._logEvent('warn', 'level_skipped', {rota: rotaRow.name, roster: rosterRow.name, order: rosterRow.order, reason: 'no_active_members'});
            return null;
        }
        var delayMinutes = this._parseDelayMinutes(rosterRow.time_before_escalation);

        if (this._isSingleIncumbent(memberRows)) {
            var userId = this._pickDirectUser(memberRows, asOf, emailToId, this._rosterContext(rotaRow.name, rosterRow.name));
            return {escalation_delay_in_minutes: delayMinutes, targets: [{id: userId, type: 'user_reference'}]};
        }

        // single_region groups don't have a coverage window computed at all (there's
        // only one region, so there's nothing to restrict WHEN this schedule
        // applies -- it's whoever's turn it is, all the time), same as the v2 file's
        // behavior of never setting .restrictions here.
        var tzName = this._canonicalizeTimeZone(rotaRow.schedule_time_zone);
        var namePrefix = (rotaRow.name.indexOf(rotaRow.group) === 0) ? rotaRow.name : (rotaRow.group + ' - ' + rotaRow.name);
        var event = this._buildEvent(rosterRow, rotaRow, memberRows, this._defaultAlwaysOnWindow(tzName, memberRows), asOf, emailToId, tzName);
        var scheduleName = this._syncedName(namePrefix + ' - ' + rosterRow.name);
        var scheduleId = this._upsertScheduleV3(scheduleName, tzName, this.SYNCED_DESCRIPTION, [event], dryRun, collected);
        return {escalation_delay_in_minutes: delayMinutes, targets: [{id: scheduleId, type: 'schedule_v3_reference'}]};
    },

    // single_region: one EP per (region, group) -- trivial since there's only one region.
    _buildSingleRegionEscalationPolicies: function(groupName, snow, asOf, dryRun, collected) {
        var emailToId = this._emailToIdCache || (this._emailToIdCache = this._pdGetAllUsers());
        var rotas = snow.rotasForGroup();
        for (var i = 0; i < rotas.length; i++) {
            var rotaRow = rotas[i];
            var rosterRows = (snow.rosterByRotaSysId[rotaRow.sys_id] || []).slice();
            if (rosterRows.length === 0) {
                this._log('warn', groupName + ' / ' + rotaRow.name + ' has no roster rows at all; skipping');
                continue;
            }
            var self = this;
            rosterRows.sort(function(a, b) { return self._parseOrder(a.order) - self._parseOrder(b.order); });

            var rules = [];
            for (var r = 0; r < rosterRows.length; r++) {
                var rule = this._buildEscalationRule(rosterRows[r], rotaRow, snow, asOf, emailToId, dryRun, collected);
                if (rule) rules.push(rule);
            }
            var catchAll = this._buildCatchAllRule([rotaRow], emailToId);
            if (catchAll) rules.push(catchAll);
            if (rules.length === 0) {
                this._logEvent('warn', 'policy_skipped', {group: groupName, rota: rotaRow.name, reason: 'no_staffed_roster_and_no_catch_all'},
                    'nothing to build; its PagerDuty policy is left untouched');
                continue;
            }

            var epName = (rotaRow.name.indexOf(groupName) === 0) ? rotaRow.name : (groupName + ' - ' + rotaRow.name);
            var epPayload = {
                escalation_policy: {
                    type: 'escalation_policy',
                    name: this._syncedName(epName),
                    description: this.SYNCED_DESCRIPTION,
                    num_loops: this._numLoops(),
                    escalation_rules: rules
                }
            };
            this._upsertEscalationPolicy(epPayload, dryRun, collected);
        }
    },

    // follow_the_sun: one EP per GROUP, each level a single v3 schedule made of one
    // event per region (was: one schedule made of one restricted layer per region).
    // A roster's level is its POSITION among its own rota's rosters, sorted by
    // rosterRow.order (_followTheSunLevels) -- not the raw order value. ServiceNow
    // only uses order to sequence the rosters WITHIN a rota, and rotas whose
    // coverage overlaps are on call at the same time, each starting at its own
    // first roster. Grouping by raw order put an overlapping rota's only roster
    // (Major Incident (Global)'s "Escalations 1", order 700, meant as an extra
    // primary) into a fifth level of its own instead of level 1. For rotas whose
    // order values line up (100/200/300/...), which is every other group exported
    // so far, position and order give identical levels. The canonicalized role name
    // is used only for the schedule's display name (_followTheSunScheduleName).
    _buildFollowTheSunEscalationPolicy: function(groupName, snow, coverageWindows, asOf, dryRun, collected) {
        var emailToId = this._emailToIdCache || (this._emailToIdCache = this._pdGetAllUsers());
        var rotas = snow.rotasForGroup();

        var levels = this._followTheSunLevels(rotas, snow); // level number (1-based) -> [{rosterRow, rotaRow}, ...]

        this._warnIfWindowsDontTile(groupName, rotas, coverageWindows);
        this._warnIfOrderLevelsDisagreeOnName(groupName, levels);

        var levelKeys = [];
        for (var level in levels) { if (levels.hasOwnProperty(level)) levelKeys.push(parseInt(level, 10)); }
        levelKeys.sort(function(a, b) { return a - b; });

        var rules = [];
        var usedScheduleNames = {};
        for (var k = 0; k < levelKeys.length; k++) {
            var entries = levels[levelKeys[k]];
            var levelLabel = this._pickLevelLabel(entries);
            var levelRosterRows = [];
            for (var le = 0; le < entries.length; le++) levelRosterRows.push(entries[le].rosterRow);
            if (!this._anyRosterHasActiveMembers(levelRosterRows, snow, asOf)) {
                this._logEvent('warn', 'level_skipped', {group: groupName, level_number: levelKeys[k], level: levelLabel,
                    rosters: this._describeRosters(levelRosterRows, snow), reason: 'no_active_members'});
                continue;
            }
            var targetTz = this._canonicalizeTimeZone(entries[0].rotaRow.schedule_time_zone);
            var events = [];
            var maxDelay = 1;
            for (var e = 0; e < entries.length; e++) {
                var rosterRow = entries[e].rosterRow;
                var rotaRow2 = entries[e].rotaRow;
                var memberRows = snow.membersByRosterSysId[rosterRow.sys_id] || [];

                var window = coverageWindows[rotaRow2.sys_id];
                if (!window) {
                    this._log('warn', 'no coverage window for "' + rotaRow2.name + '" (' + groupName + ' / ' + levelLabel +
                        ') despite this group being classified follow_the_sun; building this event as always-on -- treat as a bug');
                    window = this._defaultAlwaysOnWindow(this._canonicalizeTimeZone(rotaRow2.schedule_time_zone), memberRows);
                    window.tz = this._canonicalizeTimeZone(rotaRow2.schedule_time_zone);
                }
                events.push(this._buildEvent(rosterRow, rotaRow2, memberRows, window, asOf, emailToId, window.tz || targetTz));
                maxDelay = Math.max(maxDelay, this._parseDelayMinutes(rosterRow.time_before_escalation));
            }

            var scheduleName = this._followTheSunScheduleName(groupName, levelLabel, levelKeys[k], usedScheduleNames);
            var scheduleId = this._upsertScheduleV3(scheduleName, targetTz, this.SYNCED_DESCRIPTION, events, dryRun, collected);
            rules.push({
                escalation_delay_in_minutes: maxDelay,
                targets: [{id: scheduleId, type: 'schedule_v3_reference'}]
            });
        }

        var catchAll = this._buildScopedCatchAllRule(groupName, rotas, coverageWindows, emailToId, dryRun, collected);
        if (catchAll) rules.push(catchAll);
        if (rules.length === 0) {
            this._logEvent('warn', 'group_skipped', {group: groupName, reason: 'no_level_with_active_members_and_no_catch_all'},
                'PagerDuty objects left untouched');
            collected.skipped = 'no escalation level has active members; PagerDuty objects left untouched';
            return;
        }

        var epPayload = {
            escalation_policy: {
                type: 'escalation_policy',
                name: this._syncedName(groupName),
                description: this.SYNCED_DESCRIPTION,
                num_loops: this._numLoops(),
                escalation_rules: rules
            }
        };
        this._upsertEscalationPolicy(epPayload, dryRun, collected);
    },

    // Picks a display label for an order-grouped level by majority vote across the
    // regions in it, instead of just canonicalizing whichever region happened to be
    // first in iteration order. Order is what makes this possible: because it's
    // already the mechanism grouping the "right" regions together (see
    // _buildFollowTheSunEscalationPolicy), the most common name *within that group*
    // is a much better signal for the correct label than either an arbitrary first
    // entry or ROLE_CANONICALIZATION's hardcoded typo list alone -- it naturally
    // picks a sensible label even for a typo variant nobody's cataloged, and (as a
    // side effect) tends to pick the "right" name even when one region's order value
    // is itself wrong (see _warnIfOrderLevelsDisagreeOnName, which still separately
    // flags that case rather than silently absorbing it here).
    // Level number (1-based) -> [{rosterRow, rotaRow}, ...]: each rota's rosters sorted
    // by order, the first one at level 1, the second at level 2, and so on. Rosters
    // with no member in force were already dropped (_dropEmptyRosters), so a gap in
    // one rota's order values doesn't leave an empty level for it. Sorting is stable
    // across ties only as far as Array.sort is; two rosters in ONE rota sharing an
    // order value is ambiguous in ServiceNow too.
    _followTheSunLevels: function(rotas, snow) {
        var self = this;
        var levels = {};
        for (var i = 0; i < rotas.length; i++) {
            var rosterRows = (snow.rosterByRotaSysId[rotas[i].sys_id] || []).slice();
            rosterRows.sort(function(a, b) { return self._parseOrder(a.order) - self._parseOrder(b.order); });
            for (var j = 0; j < rosterRows.length; j++) {
                var levelNumber = j + 1;
                levels[levelNumber] = levels[levelNumber] || [];
                levels[levelNumber].push({rosterRow: rosterRows[j], rotaRow: rotas[i]});
            }
        }
        return levels;
    },

    // "<prefix><group> - <label>", unless an earlier level of this policy already
    // took that name, in which case " (level N)" is appended. Two levels upserting
    // the same schedule name is not cosmetic: the second upsert finds the first
    // one's schedule, ends its events and replaces them, and both rules then
    // target one schedule (seen live: "Escalations 1 - Primary" wiped out Major
    // Incident (Global)'s real Primary level). The first level to claim a name
    // keeps it, so existing schedules aren't renamed.
    _followTheSunScheduleName: function(groupName, levelLabel, levelNumber, usedScheduleNames) {
        var name = this._syncedName(groupName + ' - ' + levelLabel);
        if (usedScheduleNames.hasOwnProperty(name)) {
            var distinct = this._syncedName(groupName + ' - ' + levelLabel + ' (level ' + levelNumber + ')');
            this._logEvent('warn', 'schedule_name_collision', {group: groupName, level_number: levelNumber, label: levelLabel,
                schedule: distinct}, 'an earlier level already uses "' + name + '"');
            name = distinct;
        }
        usedScheduleNames[name] = true;
        return name;
    },

    _pickLevelLabel: function(entries) {
        var votes = {};
        for (var i = 0; i < entries.length; i++) {
            var canonical = this._canonicalizeRole(entries[i].rosterRow.name);
            votes[canonical] = (votes[canonical] || 0) + 1;
        }
        var winner = null, winnerCount = 0;
        for (var name in votes) {
            if (votes.hasOwnProperty(name) && votes[name] > winnerCount) {
                winner = name;
                winnerCount = votes[name];
            }
        }
        return winner;
    },

    // Follow-the-sun levels group each rota's Nth roster together (see
    // _followTheSunLevels), which assumes every region's Nth roster is the same
    // logical tier. This is a sanity check on that assumption, not a correction to
    // it: if one level holds rosters whose role names canonicalize differently, log
    // it loudly -- that's either a real data problem (a roster's order value in
    // cmn_rota_roster puts it in the wrong position in its rota) or an intentional
    // structure this grouping doesn't handle well. Cosmetic typos already covered by
    // ROLE_CANONICALIZATION don't trigger this (they canonicalize to the same name),
    // only a genuine mismatch does -- this exact scenario was found on a real
    // instance (Global NoSQL ADMIN's EMEA region has "Regional DBA Manager" as its
    // second roster while every other region has "Secondary").
    _warnIfOrderLevelsDisagreeOnName: function(groupName, levels) {
        for (var level in levels) {
            if (!levels.hasOwnProperty(level)) continue;
            var entries = levels[level];
            var namesSeen = {};
            for (var i = 0; i < entries.length; i++) {
                namesSeen[this._canonicalizeRole(entries[i].rosterRow.name)] = true;
            }
            var distinctNames = [];
            for (var n in namesSeen) { if (namesSeen.hasOwnProperty(n)) distinctNames.push(n); }
            if (distinctNames.length > 1) {
                this._log('warn', '"' + groupName + '" level ' + level + ' groups regions with different role names [' +
                    distinctNames.join(', ') + '] into the same escalation rule/schedule because each is roster #' + level +
                    ' (by order) in its rota. If that\'s not intended, fix the order value on the mismatched roster ' +
                    'row(s) in cmn_rota_roster.');
            }
        }
    },

    _warnIfWindowsDontTile: function(groupName, rotas, coverageWindows) {
        var everyDaySeconds = 0;
        var partialWeekRotas = [];
        for (var i = 0; i < rotas.length; i++) {
            var window = coverageWindows[rotas[i].sys_id];
            if (!window) continue;
            if (this._daysAreEveryDay(window.days)) {
                everyDaySeconds += window.durationSeconds;
            } else {
                partialWeekRotas.push(rotas[i].name);
            }
        }
        if (partialWeekRotas.length > 0) {
            this._log('info', 'NOTE: ' + groupName + ' has rota(s) with a partial-week coverage window [' +
                partialWeekRotas.join(', ') + ']; excluded from the tiling check below.');
        }
        var totalHours = everyDaySeconds / 3600;
        if (Math.abs(totalHours - 24) <= 0.05) return;
        var detail = totalHours > 24 ? 'some regions likely overlap' : 'there is likely a gap';
        this._log('info', 'NOTE: ' + groupName + '\'s every-day rotas\' coverage windows sum to ' + totalHours.toFixed(1) +
            'h, not a clean 24h -- ' + detail + '. Included as-is; worth confirming with whoever owns this rotation.');
    },

    // needs_review: one best-effort combined EP for a group that doesn't fit either
    // clean shape. See build_best_effort_escalation_policy() in the Python reference
    // for the original order-value-grouping approach this is built on, and the v2
    // file (../servicenow/PagerDutySync.js) for the fuller history of the two
    // refinements below (both found by inspecting real output against a real Wintel
    // sync, not guessed):
    //
    // 1. Rotas with exactly one roster row whose name contains "escalation" are
    //    pulled out and built as their own, later rule(s) -- not blended into the
    //    same tier as multi-row "on shift" rotas just because they happen to share
    //    an order value. Same heuristic as the v2 file, unchanged.
    // 2. Within a tier, rows are first checked for a clean alternating pattern (see
    //    _detectAlternatingGroups) and built as one rotating event
    //    (_buildAlternatingEvent) if so. Remaining rows are then checked for an
    //    identical-window-and-anchor match (_detectIdenticalGroups) and built as one
    //    every_member event (_buildEveryMemberEvent) if so -- the v3 native
    //    representation of "these people page together," all in one event's members
    //    list. This file doesn't need the v2 file's multi-schedule/multi-target-rule
    //    partitioning (_partitionUnitsByNonOverlap) for THIS purpose -- but each
    //    resulting event still gets its own rotation, one per event, since a
    //    rotation can only hold one (see ASSUMPTION 2 in the file header, and
    //    _upsertScheduleV3, which is where that actually gets handled -- not here).
    //    Everything else becomes its own ordinary event, each on its own rotation,
    //    in the same schedule.
    _buildBestEffortEscalationPolicy: function(groupName, snow, coverageWindows, asOf, dryRun, collected) {
        var emailToId = this._emailToIdCache || (this._emailToIdCache = this._pdGetAllUsers());
        this._log('info', 'NOTE: "' + groupName + '" classified needs_review -- this escalation policy is a best-effort approximation.');

        var rosterRows = snow.rostersForGroup();
        if (rosterRows.length === 0) {
            this._log('warn', 'no roster rows found for ' + groupName + '; nothing to build');
            return null;
        }

        var rotaRosterCounts = {};
        for (var c = 0; c < rosterRows.length; c++) {
            rotaRosterCounts[rosterRows[c].rota_sys_id] = (rotaRosterCounts[rosterRows[c].rota_sys_id] || 0) + 1;
        }
        var primaryRows = [];
        var escalationOnlyRows = [];
        for (var i = 0; i < rosterRows.length; i++) {
            var row = rosterRows[i];
            var isEscalationOnly = this._isEscalationOnlyRoster(row, rotaRosterCounts[row.rota_sys_id]);
            if (isEscalationOnly) {
                escalationOnlyRows.push(row);
            } else {
                primaryRows.push(row);
            }
        }
        if (escalationOnlyRows.length > 0) {
            var escalationOnlyNames = [];
            for (var n = 0; n < escalationOnlyRows.length; n++) escalationOnlyNames.push(escalationOnlyRows[n].name);
            this._log('info', 'NOTE: ' + groupName + ': treating single-tier roster(s) named like an escalation contact as a ' +
                'later escalation rule, not the same tier as multi-tier "on shift" rosters: [' +
                escalationOnlyNames.join(', ') + ']');
        }

        var rules = this._buildOrderedRulesForRows(groupName, primaryRows, snow, coverageWindows, asOf, emailToId, dryRun, collected);
        rules = rules.concat(
            this._buildOrderedRulesForRows(groupName + ' - escalation', escalationOnlyRows, snow, coverageWindows, asOf, emailToId, dryRun, collected)
        );

        var catchAll = this._buildCatchAllRule(snow.rotasForGroup(), emailToId);
        if (catchAll) rules.push(catchAll);
        if (rules.length === 0) {
            this._logEvent('warn', 'group_skipped', {group: groupName, reason: 'no_level_with_active_members_and_no_catch_all'},
                'PagerDuty objects left untouched');
            collected.skipped = 'no escalation level has active members; PagerDuty objects left untouched';
            return null;
        }

        var epPayload = {
            escalation_policy: {
                type: 'escalation_policy',
                // Same name as the follow_the_sun/single_region paths give this group's
                // policy -- the "needs review" flag lives in the description, NOT the
                // name. It used to be a name suffix, which meant any change to a group's
                // classification (confirmed live: a rota's coverage window disappearing
                // flipped a group follow_the_sun -> needs_review) changed the policy's
                // identity, so _findByName found nothing and a second, duplicate policy
                // (plus a differently-named schedule set) was created alongside the
                // original instead of updating it.
                name: this._syncedName(groupName),
                description: this.SYNCED_DESCRIPTION + ' NEEDS REVIEW: this group did not fit a clean follow-the-sun ' +
                    'shape (see PagerDutySync log for the reason), so this policy is a best-effort approximation.',
                num_loops: this._numLoops(),
                escalation_rules: rules
            }
        };
        this._upsertEscalationPolicy(epPayload, dryRun, collected);
    },

    // Groups rosterRows by order (ascending) and builds one escalation rule per
    // order value, via _buildRuleForLevel. Returns [] for an empty rosterRows list,
    // so callers can freely concat the result (e.g. an empty escalation-only split).
    _buildOrderedRulesForRows: function(scheduleNamePrefix, rosterRows, snow, coverageWindows, asOf, emailToId, dryRun, collected) {
        if (rosterRows.length === 0) return [];

        var byOrder = {};
        var orderKeys = [];
        for (var i = 0; i < rosterRows.length; i++) {
            var orderNum = this._parseOrder(rosterRows[i].order);
            if (!byOrder.hasOwnProperty(orderNum)) { byOrder[orderNum] = []; orderKeys.push(orderNum); }
            byOrder[orderNum].push(rosterRows[i]);
        }
        orderKeys.sort(function(a, b) { return a - b; });

        var rules = [];
        for (var k = 0; k < orderKeys.length; k++) {
            var levelRule = this._buildRuleForLevel(
                scheduleNamePrefix, orderKeys[k], byOrder[orderKeys[k]], snow, coverageWindows, asOf, emailToId, dryRun, collected
            );
            if (levelRule) rules.push(levelRule);
        }
        return rules;
    },

    // Builds one escalation rule for a single order level: a direct user target if
    // every row is single-incumbent, otherwise ONE v3 schedule with one rotation
    // per row (or per detected alternating/identical group), each rotation holding
    // exactly one event -- no more multi-schedule bucketing (see the class comment
    // above _buildBestEffortEscalationPolicy and ASSUMPTION 2 in the file header).
    _buildRuleForLevel: function(scheduleNamePrefix, orderValue, rowsAtLevel, snow, coverageWindows, asOf, emailToId, dryRun, collected) {
        if (!this._anyRosterHasActiveMembers(rowsAtLevel, snow, asOf)) {
            this._logEvent('warn', 'level_skipped', {prefix: scheduleNamePrefix, order: orderValue,
                rosters: this._describeRosters(rowsAtLevel, snow), reason: 'no_active_members'});
            return null;
        }
        var allSingleIncumbent = true;
        for (var r = 0; r < rowsAtLevel.length; r++) {
            var memberRowsAtLevel = snow.membersByRosterSysId[rowsAtLevel[r].sys_id] || [];
            if (!this._isSingleIncumbent(memberRowsAtLevel)) allSingleIncumbent = false;
        }

        var delayMinutes = 1;
        for (var d = 0; d < rowsAtLevel.length; d++) {
            delayMinutes = Math.max(delayMinutes, this._parseDelayMinutes(rowsAtLevel[d].time_before_escalation));
        }

        if (allSingleIncumbent) {
            // A direct user target is on call around the clock. That is only right when the roster's
            // coverage is round-the-clock too; a region that covers only its own hours must stay a
            // windowed schedule, otherwise every region's named person is paged at all hours.
            for (var w = 0; w < rowsAtLevel.length; w++) {
                var rowWindow = coverageWindows[rowsAtLevel[w].rota_sys_id];
                if (rowWindow && !(rowWindow.days.length === 7 && rowWindow.durationSeconds >= 86399)) {
                    allSingleIncumbent = false;
                    break;
                }
            }
        }

        if (allSingleIncumbent) {
            // Every row at this level names its own person -- e.g. Wintel's
            // "escalation only" tier is 5 single-incumbent rows, one real named
            // contact per region (LATAM, Manila, NA, APAC, EMEA). Confirmed live:
            // picking just the first non-fallback candidate silently dropped 4 of
            // those 5 regions' contacts from the built policy -- only the target
            // list's FIRST match ever made it in. Every distinct resolved person
            // is a target now, matching PagerDuty's native "multiple targets in
            // one rule = notify all simultaneously" -- no schedule/event needed
            // for this, since these are static individuals, not a rotation.
            // Falls back to a single fallback-user target only if literally none
            // of the rows resolved to a real person.
            var targets = [];
            var seenUserIds = {};
            for (var s = 0; s < rowsAtLevel.length; s++) {
                var memberRows = snow.membersByRosterSysId[rowsAtLevel[s].sys_id] || [];
                var candidate = this._pickDirectUser(memberRows, asOf, emailToId,
                    this._rosterContext((snow.rotaBySysId[rowsAtLevel[s].rota_sys_id] || {}).name, rowsAtLevel[s].name));
                if (candidate === this.FALLBACK_USER_ID || seenUserIds.hasOwnProperty(candidate)) continue;
                seenUserIds[candidate] = true;
                targets.push({id: candidate, type: 'user_reference'});
            }
            if (targets.length === 0) {
                this._noteFallback('no_one_at_this_level_resolved', 'level ' + orderValue + ' of ' + scheduleNamePrefix, '');
                targets = [{id: this.FALLBACK_USER_ID, type: 'user_reference'}];
            }
            if (targets.length > 10) {
                this._log('warn', 'PagerDutySync: ' + scheduleNamePrefix + ' order=' + orderValue + ' has ' + targets.length +
                    ' distinct single-incumbent people -- PagerDuty escalation rules cap targets at 10; keeping ' +
                    'the first 10 and dropping the rest (' + (targets.length - 10) + ' person(s) not represented)');
                targets = targets.slice(0, 10);
            }
            return {escalation_delay_in_minutes: delayMinutes, targets: targets};
        }

        var firstRota = snow.rotaBySysId[rowsAtLevel[0].rota_sys_id];
        var targetTz = this._canonicalizeTimeZone(firstRota.schedule_time_zone);

        var alt = this._detectAlternatingGroups(rowsAtLevel, coverageWindows);
        var events = [];
        for (var g = 0; g < alt.alternatingGroups.length; g++) {
            var group = alt.alternatingGroups[g];
            var sharedWindow = coverageWindows[group[0].rota_sys_id];
            var groupNames = [];
            for (var gi = 0; gi < group.length; gi++) groupNames.push(group[gi].name);
            this._log('info', 'NOTE: ' + scheduleNamePrefix + ' order=' + orderValue + ': detected an alternating group ' +
                '(repeat_count=' + sharedWindow.repeatCount + ') -- built as one rotating v3 event: [' +
                groupNames.join(', ') + ']');
            events.push(this._buildAlternatingEvent(group, sharedWindow, snow, asOf, emailToId, sharedWindow.tz || targetTz));
        }

        var ident = this._detectIdenticalGroups(alt.remainingRows, coverageWindows);
        for (var ig = 0; ig < ident.identicalGroups.length; ig++) {
            var identGroup = ident.identicalGroups[ig];
            var identWindow = coverageWindows[identGroup[0].rota_sys_id];
            var identNames = [];
            for (var ii = 0; ii < identGroup.length; ii++) identNames.push(identGroup[ii].name);
            this._log('info', 'NOTE: ' + scheduleNamePrefix + ' order=' + orderValue + ': rows share an identical coverage ' +
                'window and anchor -- built as one simultaneous (every_member) v3 event: [' + identNames.join(', ') + ']');
            events.push(this._buildEveryMemberEvent(identGroup, identWindow, snow, asOf, emailToId, identWindow.tz || targetTz, identNames.join(' + ')));
        }

        for (var rr = 0; rr < ident.remaining.length; rr++) {
            var row = ident.remaining[rr];
            var rotaRow = snow.rotaBySysId[row.rota_sys_id];
            var memberRows2 = snow.membersByRosterSysId[row.sys_id] || [];
            var rowTz = this._canonicalizeTimeZone(rotaRow.schedule_time_zone);
            var window = coverageWindows[row.rota_sys_id];
            if (!window) {
                window = this._defaultAlwaysOnWindow(rowTz, memberRows2);
                window.tz = rowTz;
            }
            events.push(this._buildEvent(row, rotaRow, memberRows2, window, asOf, emailToId, window.tz || targetTz));
        }

        var scheduleName = this._syncedName(scheduleNamePrefix + ' - level ' + orderValue);
        var scheduleId = this._upsertScheduleV3(scheduleName, targetTz, this.SYNCED_DESCRIPTION, events, dryRun, collected);

        return {escalation_delay_in_minutes: delayMinutes, targets: [{id: scheduleId, type: 'schedule_v3_reference'}]};
    },

    _shapeKey: function(window) {
        if (!window) return null;
        return window.days.join(',') + '|' + window.startTimeOfDay + '|' + window.durationSeconds + '|' + (window.tz || '');
    },

    // Groups same-order-level roster rows by their rota's coverage SHAPE (days +
    // time-of-day + duration). A shape shared by exactly N rows, all with
    // repeat_count=N and N distinct phases within that cycle (see
    // _computeCoverageWindow's cyclePhase/repeatCount), is a clean N-way
    // alternation -- e.g. Wintel's "On shift 1a"/"On shift 1b" pair, confirmed
    // against real span rows (repeat_count=2 on both, anchors one week apart). Anything less clean (uneven phase coverage, mismatched
    // repeat_count, more/fewer rows than the cycle length) is left in remainingRows
    // rather than guessed at.
    //
    // Also requires each row's OWN rotation to be a plain weekly handoff
    // (rotation_interval_type=Weekly, rotation_interval_count=1) among its active
    // members -- that's what makes it valid to compress a side's own hand-off
    // rotation into consecutive turns of the shared cycle
    // (_buildAlternatingEvent/_interleaveAlternatingUsers). A side with a longer
    // or non-weekly internal cadence would interact with the alternation in a way
    // that isn't verified to be correct, so it's excluded instead of guessed at.
    //
    // Unchanged from the v2 file -- this detection is ServiceNow-side and PagerDuty-
    // API-agnostic; only what CONSUMES its output differs (_buildAlternatingEvent
    // here vs. _buildAlternatingLayer in the v2 file).
    _detectAlternatingGroups: function(rows, coverageWindows) {
        var byShape = {};
        var shapeOrder = [];
        for (var i = 0; i < rows.length; i++) {
            var window = coverageWindows[rows[i].rota_sys_id];
            var key = this._shapeKey(window);
            if (key === null) continue;
            if (!byShape.hasOwnProperty(key)) { byShape[key] = []; shapeOrder.push(key); }
            byShape[key].push({row: rows[i], window: window});
        }

        var alternatingGroups = [];
        var usedRotaIds = {};
        for (var k = 0; k < shapeOrder.length; k++) {
            var entries = byShape[shapeOrder[k]];
            if (entries.length < 2) continue;

            var repeatCount = entries[0].window.repeatCount || 1;
            var clean = repeatCount > 1 && entries.length === repeatCount;
            var phasesSeen = {};
            for (var e = 0; clean && e < entries.length; e++) {
                var w = entries[e].window;
                var row = entries[e].row;
                if ((w.repeatCount || 1) !== repeatCount || w.cyclePhase === null || !w.anchorUtcIso) { clean = false; break; }
                if (this._normalizeIntervalType(row.rotation_interval_type) !== 'weekly' || (parseInt(row.rotation_interval_count, 10) || 1) !== 1) { clean = false; break; }
                var residue = ((w.cyclePhase % repeatCount) + repeatCount) % repeatCount;
                if (phasesSeen.hasOwnProperty(residue)) { clean = false; break; }
                phasesSeen[residue] = entries[e];
            }
            if (!clean) continue;

            var ordered = [];
            for (var p = 0; p < repeatCount; p++) ordered.push(phasesSeen[p].row);
            alternatingGroups.push(ordered);
            for (var u = 0; u < ordered.length; u++) usedRotaIds[ordered[u].rota_sys_id] = true;
        }

        var remainingRows = [];
        for (var r = 0; r < rows.length; r++) {
            if (!usedRotaIds.hasOwnProperty(rows[r].rota_sys_id)) remainingRows.push(rows[r]);
        }
        return {alternatingGroups: alternatingGroups, remainingRows: remainingRows};
    },

    // Among rows NOT part of a clean alternating group (see _detectAlternatingGroups),
    // groups any that share the EXACT same coverage window AND anchor instant -- a
    // stronger condition than just sharing a shape, and the real signal for "these
    // are genuinely meant to page together" (as opposed to "happen to be on the same
    // days/time but are unrelated," which shouldn't be merged just because it's
    // convenient). Two rows with the same shape but a DIFFERENT anchor are left
    // separate -- under repeat_count=1 a different anchor means nothing about timing
    // beyond the first occurrence, so merging them would be guessing.
    //
    // New in this v3 file -- the v2 file didn't need this distinction, since its
    // overlap-partitioning treated "same shape" and "same shape + same anchor" as
    // equally conflicting (both just went through the same bucket-splitting logic).
    // Here it matters because merging into one every_member_assignment_strategy
    // event is a stronger claim ("these people are meant to page together") than
    // just "these two events happen not to collide," so it's reserved for the
    // stronger signal.
    _detectIdenticalGroups: function(rows, coverageWindows) {
        var byKey = {};
        var order = [];
        for (var i = 0; i < rows.length; i++) {
            var window = coverageWindows[rows[i].rota_sys_id];
            if (!window || !window.anchorUtcIso) continue;
            var key = this._shapeKey(window) + '|' + window.anchorUtcIso;
            if (!byKey.hasOwnProperty(key)) { byKey[key] = []; order.push(key); }
            byKey[key].push(rows[i]);
        }
        var identicalGroups = [];
        var used = {};
        for (var k = 0; k < order.length; k++) {
            var group = byKey[order[k]];
            if (group.length < 2) continue;
            identicalGroups.push(group);
            for (var g = 0; g < group.length; g++) used[group[g].rota_sys_id] = true;
        }
        var remaining = [];
        for (var r = 0; r < rows.length; r++) {
            if (!used.hasOwnProperty(rows[r].rota_sys_id)) remaining.push(rows[r]);
        }
        return {identicalGroups: identicalGroups, remaining: remaining};
    },

    // BEGIN GENERATED TIME ZONE TABLES
    // Do not edit by hand: regenerate with `java tz/BuildTzMapping.java` (see that file and tz/mapping.tsv).
    // Generated from 632 Java/ServiceNow time zone IDs and 141 PagerDuty zones, tzdata 2026e: {alias=24, approx_dst_dates=11, approx_offset=20, link=211, native=141, same_rules=225}.
    // ServiceNow ID -> PagerDuty zone with identical offsets and DST rules (2025-2039).
    TZ_CANONICAL_ALIASES: {
        'ACT': 'Australia/Darwin',
        'AET': 'Australia/Sydney',
        'AGT': 'America/Argentina/Buenos_Aires',
        'ART': 'Africa/Cairo',
        'AST': 'America/Juneau',
        'Africa/Abidjan': 'Etc/UTC',
        'Africa/Accra': 'Etc/UTC',
        'Africa/Addis_Ababa': 'Africa/Nairobi',
        'Africa/Asmara': 'Africa/Nairobi',
        'Africa/Asmera': 'Africa/Nairobi',
        'Africa/Bamako': 'Etc/UTC',
        'Africa/Bangui': 'Africa/Algiers',
        'Africa/Banjul': 'Etc/UTC',
        'Africa/Bissau': 'Africa/Monrovia',
        'Africa/Blantyre': 'Africa/Johannesburg',
        'Africa/Brazzaville': 'Africa/Algiers',
        'Africa/Bujumbura': 'Africa/Johannesburg',
        'Africa/Ceuta': 'Europe/Berlin',
        'Africa/Conakry': 'Etc/UTC',
        'Africa/Dakar': 'Etc/UTC',
        'Africa/Dar_es_Salaam': 'Africa/Nairobi',
        'Africa/Djibouti': 'Africa/Nairobi',
        'Africa/Douala': 'Africa/Algiers',
        'Africa/El_Aaiun': 'Africa/Casablanca',
        'Africa/Freetown': 'Etc/UTC',
        'Africa/Gaborone': 'Africa/Johannesburg',
        'Africa/Juba': 'Africa/Johannesburg',
        'Africa/Kampala': 'Africa/Nairobi',
        'Africa/Khartoum': 'Africa/Johannesburg',
        'Africa/Kigali': 'Africa/Johannesburg',
        'Africa/Kinshasa': 'Africa/Algiers',
        'Africa/Lagos': 'Africa/Algiers',
        'Africa/Libreville': 'Africa/Algiers',
        'Africa/Lome': 'Etc/UTC',
        'Africa/Luanda': 'Africa/Algiers',
        'Africa/Lubumbashi': 'Africa/Johannesburg',
        'Africa/Lusaka': 'Africa/Johannesburg',
        'Africa/Malabo': 'Africa/Algiers',
        'Africa/Maputo': 'Africa/Johannesburg',
        'Africa/Maseru': 'Africa/Johannesburg',
        'Africa/Mbabane': 'Africa/Johannesburg',
        'Africa/Mogadishu': 'Africa/Nairobi',
        'Africa/Ndjamena': 'Africa/Algiers',
        'Africa/Niamey': 'Africa/Algiers',
        'Africa/Nouakchott': 'Etc/UTC',
        'Africa/Ouagadougou': 'Etc/UTC',
        'Africa/Porto-Novo': 'Africa/Algiers',
        'Africa/Sao_Tome': 'Africa/Monrovia',
        'Africa/Timbuktu': 'Etc/UTC',
        'Africa/Tripoli': 'Africa/Johannesburg',
        'Africa/Tunis': 'Africa/Algiers',
        'Africa/Windhoek': 'Africa/Johannesburg',
        'America/Anchorage': 'America/Juneau',
        'America/Anguilla': 'America/La_Paz',
        'America/Antigua': 'America/La_Paz',
        'America/Araguaina': 'America/Sao_Paulo',
        'America/Argentina/Catamarca': 'America/Sao_Paulo',
        'America/Argentina/ComodRivadavia': 'America/Sao_Paulo',
        'America/Argentina/Cordoba': 'America/Sao_Paulo',
        'America/Argentina/Jujuy': 'America/Sao_Paulo',
        'America/Argentina/La_Rioja': 'America/Sao_Paulo',
        'America/Argentina/Mendoza': 'America/Sao_Paulo',
        'America/Argentina/Rio_Gallegos': 'America/Sao_Paulo',
        'America/Argentina/Salta': 'America/Sao_Paulo',
        'America/Argentina/San_Juan': 'America/Sao_Paulo',
        'America/Argentina/San_Luis': 'America/Sao_Paulo',
        'America/Argentina/Tucuman': 'America/Sao_Paulo',
        'America/Argentina/Ushuaia': 'America/Sao_Paulo',
        'America/Aruba': 'America/La_Paz',
        'America/Asuncion': 'America/Sao_Paulo',
        'America/Atikokan': 'America/Bogota',
        'America/Bahia': 'America/Sao_Paulo',
        'America/Bahia_Banderas': 'America/Mexico_City',
        'America/Barbados': 'America/Caracas',
        'America/Belem': 'America/Sao_Paulo',
        'America/Belize': 'America/Mexico_City',
        'America/Blanc-Sablon': 'America/La_Paz',
        'America/Boa_Vista': 'America/Caracas',
        'America/Boise': 'America/Denver',
        'America/Buenos_Aires': 'America/Argentina/Buenos_Aires',
        'America/Cambridge_Bay': 'America/Denver',
        'America/Campo_Grande': 'America/Caracas',
        'America/Cancun': 'America/Bogota',
        'America/Catamarca': 'America/Sao_Paulo',
        'America/Cayenne': 'America/Sao_Paulo',
        'America/Cayman': 'America/Bogota',
        'America/Ciudad_Juarez': 'America/Denver',
        'America/Coral_Harbour': 'America/Bogota',
        'America/Cordoba': 'America/Sao_Paulo',
        'America/Costa_Rica': 'America/Mexico_City',
        'America/Coyhaique': 'America/Sao_Paulo',
        'America/Creston': 'America/Phoenix',
        'America/Curacao': 'America/La_Paz',
        'America/Danmarkshavn': 'Etc/UTC',
        'America/Dawson': 'America/Phoenix',
        'America/Dawson_Creek': 'America/Phoenix',
        'America/Detroit': 'America/New_York',
        'America/Dominica': 'America/La_Paz',
        'America/Eirunepe': 'America/Bogota',
        'America/El_Salvador': 'America/Mexico_City',
        'America/Ensenada': 'America/Tijuana',
        'America/Fort_Nelson': 'America/Phoenix',
        'America/Fort_Wayne': 'America/Indiana/Indianapolis',
        'America/Fortaleza': 'America/Sao_Paulo',
        'America/Glace_Bay': 'America/Halifax',
        'America/Goose_Bay': 'America/Halifax',
        'America/Grand_Turk': 'America/New_York',
        'America/Grenada': 'America/La_Paz',
        'America/Guadeloupe': 'America/La_Paz',
        'America/Guayaquil': 'America/Bogota',
        'America/Hermosillo': 'America/Phoenix',
        'America/Indiana/Knox': 'America/Chicago',
        'America/Indiana/Marengo': 'America/New_York',
        'America/Indiana/Petersburg': 'America/New_York',
        'America/Indiana/Tell_City': 'America/Chicago',
        'America/Indiana/Vevay': 'America/New_York',
        'America/Indiana/Vincennes': 'America/New_York',
        'America/Indiana/Winamac': 'America/New_York',
        'America/Indianapolis': 'America/Indiana/Indianapolis',
        'America/Iqaluit': 'America/New_York',
        'America/Jamaica': 'America/Bogota',
        'America/Jujuy': 'America/Sao_Paulo',
        'America/Kentucky/Louisville': 'America/New_York',
        'America/Kentucky/Monticello': 'America/New_York',
        'America/Knox_IN': 'America/Chicago',
        'America/Kralendijk': 'America/La_Paz',
        'America/Louisville': 'America/New_York',
        'America/Lower_Princes': 'America/La_Paz',
        'America/Maceio': 'America/Sao_Paulo',
        'America/Managua': 'America/Mexico_City',
        'America/Manaus': 'America/Caracas',
        'America/Marigot': 'America/La_Paz',
        'America/Martinique': 'America/Caracas',
        'America/Matamoros': 'America/Chicago',
        'America/Mendoza': 'America/Sao_Paulo',
        'America/Menominee': 'America/Chicago',
        'America/Merida': 'America/Mexico_City',
        'America/Metlakatla': 'America/Juneau',
        'America/Moncton': 'America/Halifax',
        'America/Montreal': 'America/New_York',
        'America/Montserrat': 'America/La_Paz',
        'America/Nassau': 'America/New_York',
        'America/Nipigon': 'America/New_York',
        'America/Nome': 'America/Juneau',
        'America/Noronha': 'Atlantic/South_Georgia',
        'America/North_Dakota/Beulah': 'America/Chicago',
        'America/North_Dakota/Center': 'America/Chicago',
        'America/North_Dakota/New_Salem': 'America/Chicago',
        'America/Nuuk': 'America/Godthab',
        'America/Ojinaga': 'America/Chicago',
        'America/Panama': 'America/Bogota',
        'America/Pangnirtung': 'America/New_York',
        'America/Paramaribo': 'America/Sao_Paulo',
        'America/Port-au-Prince': 'America/New_York',
        'America/Port_of_Spain': 'America/La_Paz',
        'America/Porto_Acre': 'America/Bogota',
        'America/Porto_Velho': 'America/Caracas',
        'America/Punta_Arenas': 'America/Sao_Paulo',
        'America/Rainy_River': 'America/Winnipeg',
        'America/Rankin_Inlet': 'America/Chicago',
        'America/Recife': 'America/Sao_Paulo',
        'America/Resolute': 'America/Chicago',
        'America/Rio_Branco': 'America/Bogota',
        'America/Rosario': 'America/Sao_Paulo',
        'America/Santa_Isabel': 'America/Tijuana',
        'America/Santarem': 'America/Sao_Paulo',
        'America/Santo_Domingo': 'America/Caracas',
        'America/Scoresbysund': 'America/Godthab',
        'America/Shiprock': 'America/Denver',
        'America/Sitka': 'America/Juneau',
        'America/St_Barthelemy': 'America/La_Paz',
        'America/St_Kitts': 'America/La_Paz',
        'America/St_Lucia': 'America/La_Paz',
        'America/St_Thomas': 'America/La_Paz',
        'America/St_Vincent': 'America/La_Paz',
        'America/Swift_Current': 'America/Mexico_City',
        'America/Tegucigalpa': 'America/Mexico_City',
        'America/Thule': 'America/Halifax',
        'America/Thunder_Bay': 'America/New_York',
        'America/Toronto': 'America/New_York',
        'America/Tortola': 'America/La_Paz',
        'America/Virgin': 'America/La_Paz',
        'America/Whitehorse': 'America/Phoenix',
        'America/Yakutat': 'America/Juneau',
        'America/Yellowknife': 'America/Edmonton',
        'Antarctica/Casey': 'Asia/Singapore',
        'Antarctica/Davis': 'Asia/Bangkok',
        'Antarctica/DumontDUrville': 'Pacific/Port_Moresby',
        'Antarctica/Macquarie': 'Australia/Sydney',
        'Antarctica/Mawson': 'Asia/Almaty',
        'Antarctica/McMurdo': 'Pacific/Auckland',
        'Antarctica/Palmer': 'America/Sao_Paulo',
        'Antarctica/Rothera': 'America/Sao_Paulo',
        'Antarctica/South_Pole': 'Pacific/Auckland',
        'Antarctica/Syowa': 'Africa/Nairobi',
        'Antarctica/Vostok': 'Asia/Almaty',
        'Arctic/Longyearbyen': 'Europe/Berlin',
        'Asia/Aden': 'Asia/Kuwait',
        'Asia/Amman': 'Asia/Baghdad',
        'Asia/Anadyr': 'Asia/Kamchatka',
        'Asia/Aqtau': 'Asia/Almaty',
        'Asia/Aqtobe': 'Asia/Almaty',
        'Asia/Ashgabat': 'Asia/Almaty',
        'Asia/Ashkhabad': 'Asia/Almaty',
        'Asia/Atyrau': 'Asia/Almaty',
        'Asia/Bahrain': 'Asia/Baghdad',
        'Asia/Barnaul': 'Asia/Bangkok',
        'Asia/Bishkek': 'Asia/Dhaka',
        'Asia/Brunei': 'Asia/Singapore',
        'Asia/Calcutta': 'Asia/Kolkata',
        'Asia/Chita': 'Asia/Tokyo',
        'Asia/Choibalsan': 'Asia/Ulaanbaatar',
        'Asia/Chungking': 'Asia/Shanghai',
        'Asia/Dacca': 'Asia/Dhaka',
        'Asia/Damascus': 'Asia/Baghdad',
        'Asia/Dili': 'Asia/Tokyo',
        'Asia/Dubai': 'Asia/Muscat',
        'Asia/Dushanbe': 'Asia/Almaty',
        'Asia/Famagusta': 'Europe/Athens',
        'Asia/Harbin': 'Asia/Shanghai',
        'Asia/Ho_Chi_Minh': 'Asia/Bangkok',
        'Asia/Hovd': 'Asia/Bangkok',
        'Asia/Istanbul': 'Europe/Istanbul',
        'Asia/Jayapura': 'Asia/Tokyo',
        'Asia/Kashgar': 'Asia/Urumqi',
        'Asia/Katmandu': 'Asia/Kathmandu',
        'Asia/Khandyga': 'Asia/Tokyo',
        'Asia/Kuching': 'Asia/Singapore',
        'Asia/Macao': 'Asia/Hong_Kong',
        'Asia/Macau': 'Asia/Hong_Kong',
        'Asia/Makassar': 'Asia/Singapore',
        'Asia/Manila': 'Asia/Singapore',
        'Asia/Nicosia': 'Europe/Athens',
        'Asia/Novokuznetsk': 'Asia/Bangkok',
        'Asia/Omsk': 'Asia/Dhaka',
        'Asia/Oral': 'Asia/Almaty',
        'Asia/Phnom_Penh': 'Asia/Bangkok',
        'Asia/Pontianak': 'Asia/Bangkok',
        'Asia/Pyongyang': 'Asia/Tokyo',
        'Asia/Qatar': 'Asia/Baghdad',
        'Asia/Qostanay': 'Asia/Almaty',
        'Asia/Qyzylorda': 'Asia/Almaty',
        'Asia/Saigon': 'Asia/Bangkok',
        'Asia/Sakhalin': 'Asia/Magadan',
        'Asia/Samarkand': 'Asia/Almaty',
        'Asia/Tel_Aviv': 'Asia/Jerusalem',
        'Asia/Thimbu': 'Asia/Dhaka',
        'Asia/Thimphu': 'Asia/Dhaka',
        'Asia/Tomsk': 'Asia/Bangkok',
        'Asia/Ujung_Pandang': 'Asia/Singapore',
        'Asia/Ulan_Bator': 'Asia/Ulaanbaatar',
        'Asia/Ust-Nera': 'Asia/Vladivostok',
        'Asia/Vientiane': 'Asia/Bangkok',
        'Asia/Yangon': 'Asia/Rangoon',
        'Atlantic/Bermuda': 'America/Halifax',
        'Atlantic/Canary': 'Europe/London',
        'Atlantic/Faeroe': 'Europe/London',
        'Atlantic/Faroe': 'Europe/London',
        'Atlantic/Jan_Mayen': 'Europe/Berlin',
        'Atlantic/Madeira': 'Europe/London',
        'Atlantic/Reykjavik': 'Etc/UTC',
        'Atlantic/St_Helena': 'Etc/UTC',
        'Atlantic/Stanley': 'America/Sao_Paulo',
        'Australia/ACT': 'Australia/Sydney',
        'Australia/Broken_Hill': 'Australia/Adelaide',
        'Australia/Currie': 'Australia/Hobart',
        'Australia/Lindeman': 'Australia/Brisbane',
        'Australia/NSW': 'Australia/Sydney',
        'Australia/North': 'Australia/Darwin',
        'Australia/Queensland': 'Australia/Brisbane',
        'Australia/South': 'Australia/Adelaide',
        'Australia/Tasmania': 'Australia/Hobart',
        'Australia/Victoria': 'Australia/Melbourne',
        'Australia/West': 'Australia/Perth',
        'Australia/Yancowinna': 'Australia/Adelaide',
        'BET': 'America/Sao_Paulo',
        'BST': 'Asia/Dhaka',
        'Brazil/Acre': 'America/Bogota',
        'Brazil/DeNoronha': 'Atlantic/South_Georgia',
        'Brazil/East': 'America/Sao_Paulo',
        'Brazil/West': 'America/Caracas',
        'CAT': 'Africa/Harare',
        'CET': 'Europe/Amsterdam',
        'CNT': 'America/St_Johns',
        'CST': 'America/Chicago',
        'CST6CDT': 'America/Chicago',
        'CTT': 'Asia/Shanghai',
        'Canada/Atlantic': 'America/Halifax',
        'Canada/Central': 'America/Winnipeg',
        'Canada/Eastern': 'America/New_York',
        'Canada/Mountain': 'America/Edmonton',
        'Canada/Newfoundland': 'America/St_Johns',
        'Canada/Pacific': 'America/Vancouver',
        'Canada/Saskatchewan': 'America/Regina',
        'Canada/Yukon': 'America/Phoenix',
        'Chile/Continental': 'America/Santiago',
        'EAT': 'Africa/Nairobi',
        'ECT': 'Europe/Paris',
        'EET': 'Europe/Athens',
        'EST': 'America/Bogota',
        'EST5EDT': 'America/New_York',
        'Egypt': 'Africa/Cairo',
        'Eire': 'Europe/London',
        'Etc/GMT': 'Etc/UTC',
        'Etc/GMT+0': 'Etc/UTC',
        'Etc/GMT+1': 'Atlantic/Cape_Verde',
        'Etc/GMT+10': 'Pacific/Honolulu',
        'Etc/GMT+11': 'Pacific/Midway',
        'Etc/GMT+2': 'Atlantic/South_Georgia',
        'Etc/GMT+3': 'America/Sao_Paulo',
        'Etc/GMT+4': 'America/La_Paz',
        'Etc/GMT+5': 'America/Bogota',
        'Etc/GMT+6': 'America/Regina',
        'Etc/GMT+7': 'America/Phoenix',
        'Etc/GMT-0': 'Etc/UTC',
        'Etc/GMT-1': 'Africa/Algiers',
        'Etc/GMT-10': 'Pacific/Port_Moresby',
        'Etc/GMT-11': 'Pacific/Guadalcanal',
        'Etc/GMT-12': 'Pacific/Majuro',
        'Etc/GMT-13': 'Pacific/Apia',
        'Etc/GMT-2': 'Africa/Johannesburg',
        'Etc/GMT-3': 'Africa/Nairobi',
        'Etc/GMT-4': 'Asia/Muscat',
        'Etc/GMT-5': 'Asia/Almaty',
        'Etc/GMT-6': 'Asia/Urumqi',
        'Etc/GMT-7': 'Asia/Bangkok',
        'Etc/GMT-8': 'Asia/Singapore',
        'Etc/GMT-9': 'Asia/Tokyo',
        'Etc/GMT0': 'Etc/UTC',
        'Etc/Greenwich': 'Etc/UTC',
        'Etc/UCT': 'Etc/UTC',
        'Etc/Universal': 'Etc/UTC',
        'Etc/Zulu': 'Etc/UTC',
        'Europe/Andorra': 'Europe/Berlin',
        'Europe/Astrakhan': 'Europe/Samara',
        'Europe/Belfast': 'Europe/London',
        'Europe/Busingen': 'Europe/Zurich',
        'Europe/Chisinau': 'Europe/Athens',
        'Europe/Gibraltar': 'Europe/Berlin',
        'Europe/Guernsey': 'Europe/London',
        'Europe/Isle_of_Man': 'Europe/London',
        'Europe/Jersey': 'Europe/London',
        'Europe/Kirov': 'Europe/Istanbul',
        'Europe/Kyiv': 'Europe/Kiev',
        'Europe/Luxembourg': 'Europe/Amsterdam',
        'Europe/Malta': 'Europe/Berlin',
        'Europe/Mariehamn': 'Europe/Helsinki',
        'Europe/Monaco': 'Europe/Paris',
        'Europe/Nicosia': 'Europe/Athens',
        'Europe/Oslo': 'Europe/Berlin',
        'Europe/Podgorica': 'Europe/Belgrade',
        'Europe/San_Marino': 'Europe/Rome',
        'Europe/Saratov': 'Europe/Samara',
        'Europe/Simferopol': 'Europe/Istanbul',
        'Europe/Tirane': 'Europe/Berlin',
        'Europe/Tiraspol': 'Europe/Athens',
        'Europe/Ulyanovsk': 'Europe/Samara',
        'Europe/Uzhgorod': 'Europe/Kiev',
        'Europe/Vaduz': 'Europe/Zurich',
        'Europe/Vatican': 'Europe/Rome',
        'Europe/Zaporozhye': 'Europe/Kiev',
        'GB': 'Europe/London',
        'GB-Eire': 'Europe/London',
        'GMT': 'Etc/UTC',
        'GMT0': 'Etc/UTC',
        'Greenwich': 'Etc/UTC',
        'HST': 'Pacific/Honolulu',
        'Hongkong': 'Asia/Hong_Kong',
        'IET': 'America/Indiana/Indianapolis',
        'IST': 'Asia/Kolkata',
        'Iceland': 'Etc/UTC',
        'Indian/Antananarivo': 'Africa/Nairobi',
        'Indian/Chagos': 'Asia/Dhaka',
        'Indian/Christmas': 'Asia/Bangkok',
        'Indian/Cocos': 'Asia/Rangoon',
        'Indian/Comoro': 'Africa/Nairobi',
        'Indian/Kerguelen': 'Asia/Almaty',
        'Indian/Mahe': 'Asia/Muscat',
        'Indian/Maldives': 'Asia/Almaty',
        'Indian/Mauritius': 'Asia/Muscat',
        'Indian/Mayotte': 'Africa/Nairobi',
        'Indian/Reunion': 'Asia/Muscat',
        'Iran': 'Asia/Tehran',
        'Israel': 'Asia/Jerusalem',
        'JST': 'Asia/Tokyo',
        'Jamaica': 'America/Bogota',
        'Japan': 'Asia/Tokyo',
        'Kwajalein': 'Asia/Kamchatka',
        'Libya': 'Africa/Johannesburg',
        'MET': 'Europe/Amsterdam',
        'MIT': 'Pacific/Apia',
        'MST': 'America/Phoenix',
        'MST7MDT': 'America/Denver',
        'Mexico/BajaNorte': 'America/Tijuana',
        'Mexico/BajaSur': 'America/Mazatlan',
        'Mexico/General': 'America/Mexico_City',
        'NET': 'Asia/Yerevan',
        'NST': 'Pacific/Auckland',
        'NZ': 'Pacific/Auckland',
        'NZ-CHAT': 'Pacific/Chatham',
        'Navajo': 'America/Denver',
        'PLT': 'Asia/Karachi',
        'PNT': 'America/Phoenix',
        'PRC': 'Asia/Shanghai',
        'PRT': 'America/Puerto_Rico',
        'PST': 'America/Los_Angeles',
        'PST8PDT': 'America/Los_Angeles',
        'Pacific/Bougainville': 'Pacific/Guadalcanal',
        'Pacific/Chuuk': 'Pacific/Port_Moresby',
        'Pacific/Efate': 'Pacific/Guadalcanal',
        'Pacific/Enderbury': 'Pacific/Apia',
        'Pacific/Funafuti': 'Pacific/Majuro',
        'Pacific/Galapagos': 'America/Mexico_City',
        'Pacific/Johnston': 'Pacific/Honolulu',
        'Pacific/Kanton': 'Pacific/Apia',
        'Pacific/Kosrae': 'Pacific/Guadalcanal',
        'Pacific/Kwajalein': 'Pacific/Fiji',
        'Pacific/Nauru': 'Pacific/Fiji',
        'Pacific/Niue': 'Pacific/Midway',
        'Pacific/Palau': 'Asia/Tokyo',
        'Pacific/Pohnpei': 'Pacific/Guadalcanal',
        'Pacific/Ponape': 'Pacific/Guadalcanal',
        'Pacific/Rarotonga': 'Pacific/Honolulu',
        'Pacific/Saipan': 'Pacific/Guam',
        'Pacific/Samoa': 'Pacific/Midway',
        'Pacific/Tahiti': 'Pacific/Honolulu',
        'Pacific/Tarawa': 'Pacific/Majuro',
        'Pacific/Truk': 'Pacific/Port_Moresby',
        'Pacific/Wake': 'Pacific/Majuro',
        'Pacific/Wallis': 'Pacific/Majuro',
        'Pacific/Yap': 'Pacific/Port_Moresby',
        'Poland': 'Europe/Warsaw',
        'Portugal': 'Europe/Lisbon',
        'ROK': 'Asia/Seoul',
        'SST': 'Pacific/Guadalcanal',
        'Singapore': 'Asia/Singapore',
        'SystemV/AST4': 'America/La_Paz',
        'SystemV/CST6': 'America/Regina',
        'SystemV/EST5': 'America/Bogota',
        'SystemV/HST10': 'Pacific/Honolulu',
        'SystemV/MST7': 'America/Phoenix',
        'Turkey': 'Europe/Istanbul',
        'UCT': 'Etc/UTC',
        'US/Alaska': 'America/Juneau',
        'US/Arizona': 'America/Phoenix',
        'US/Central': 'America/Chicago',
        'US/East-Indiana': 'America/Indiana/Indianapolis',
        'US/Eastern': 'America/New_York',
        'US/Hawaii': 'Pacific/Honolulu',
        'US/Indiana-Starke': 'America/Chicago',
        'US/Michigan': 'America/New_York',
        'US/Mountain': 'America/Denver',
        'US/Pacific': 'America/Los_Angeles',
        'US/Samoa': 'Pacific/Midway',
        'UTC': 'Etc/UTC',
        'Universal': 'Etc/UTC',
        'VST': 'Asia/Bangkok',
        'W-SU': 'Europe/Moscow',
        'WET': 'Europe/Lisbon',
        'Zulu': 'Etc/UTC'
    },

    // ServiceNow ID -> nearest PagerDuty zone, where PagerDuty has no exact equivalent (logged as a warning when used).
    TZ_APPROXIMATE_ALIASES: {
        'America/Adak': 'Pacific/Honolulu', // -10:00/-09:00 -> -10:00/-10:00
        'America/Atka': 'Pacific/Honolulu', // -10:00/-09:00 -> -10:00/-10:00
        'America/Havana': 'America/New_York', // -05:00/-04:00 -> -05:00/-04:00 (different DST dates)
        'America/Miquelon': 'America/St_Johns', // -03:00/-02:00 -> -03:30/-02:30
        'Antarctica/Troll': 'Europe/London', // Z/+02:00 -> Z/+01:00
        'Asia/Beirut': 'Asia/Jerusalem', // +02:00/+03:00 -> +02:00/+03:00 (different DST dates)
        'Asia/Gaza': 'Asia/Jerusalem', // +02:00/+03:00 -> +02:00/+03:00 (different DST dates)
        'Asia/Hebron': 'Asia/Jerusalem', // +02:00/+03:00 -> +02:00/+03:00 (different DST dates)
        'Australia/Eucla': 'Asia/Tokyo', // +08:45/+08:45 -> +09:00/+09:00
        'Australia/LHI': 'Australia/Sydney', // +11:00/+10:30 -> +11:00/+10:00
        'Australia/Lord_Howe': 'Australia/Sydney', // +11:00/+10:30 -> +11:00/+10:00
        'Chile/EasterIsland': 'America/Mexico_City', // -05:00/-06:00 -> -06:00/-06:00
        'Cuba': 'America/New_York', // -05:00/-04:00 -> -05:00/-04:00 (different DST dates)
        'Etc/GMT+8': 'America/Los_Angeles', // -08:00/-08:00 -> -08:00/-07:00
        'Etc/GMT+9': 'America/Juneau', // -09:00/-09:00 -> -09:00/-08:00
        'Etc/GMT-14': 'Pacific/Chatham', // +14:00/+14:00 -> +13:45/+12:45
        'Pacific/Easter': 'America/Mexico_City', // -05:00/-06:00 -> -06:00/-06:00
        'Pacific/Gambier': 'America/Juneau', // -09:00/-09:00 -> -09:00/-08:00
        'Pacific/Kiritimati': 'Pacific/Chatham', // +14:00/+14:00 -> +13:45/+12:45
        'Pacific/Marquesas': 'Pacific/Honolulu', // -09:30/-09:30 -> -10:00/-10:00
        'Pacific/Norfolk': 'Pacific/Fiji', // +12:00/+11:00 -> +12:00/+12:00
        'Pacific/Pitcairn': 'America/Los_Angeles', // -08:00/-08:00 -> -08:00/-07:00
        'SystemV/AST4ADT': 'America/Halifax', // -04:00/-03:00 -> -04:00/-03:00 (different DST dates)
        'SystemV/CST6CDT': 'America/Chicago', // -06:00/-05:00 -> -06:00/-05:00 (different DST dates)
        'SystemV/EST5EDT': 'America/New_York', // -05:00/-04:00 -> -05:00/-04:00 (different DST dates)
        'SystemV/MST7MDT': 'America/Denver', // -07:00/-06:00 -> -07:00/-06:00 (different DST dates)
        'SystemV/PST8': 'America/Los_Angeles', // -08:00/-08:00 -> -08:00/-07:00
        'SystemV/PST8PDT': 'America/Los_Angeles', // -08:00/-07:00 -> -08:00/-07:00 (different DST dates)
        'SystemV/YST9': 'America/Juneau', // -09:00/-09:00 -> -09:00/-08:00
        'SystemV/YST9YDT': 'America/Juneau', // -09:00/-08:00 -> -09:00/-08:00 (different DST dates)
        'US/Aleutian': 'Pacific/Honolulu' // -10:00/-09:00 -> -10:00/-10:00
    },

    // Every zone PagerDuty accepts, with its standard-time (non-DST) UTC offset in seconds -- the fallback for
    // _localizedIso, and the list _canonicalizeTimeZone checks against.
    STANDARD_UTC_OFFSET_SECONDS: {
        'Africa/Algiers': 3600,
        'Africa/Cairo': 7200,
        'Africa/Casablanca': 0,
        'Africa/Harare': 7200,
        'Africa/Johannesburg': 7200,
        'Africa/Monrovia': 0,
        'Africa/Nairobi': 10800,
        'America/Argentina/Buenos_Aires': -10800,
        'America/Bogota': -18000,
        'America/Caracas': -14400,
        'America/Chicago': -21600,
        'America/Chihuahua': -21600,
        'America/Cuiaba': -14400,
        'America/Denver': -25200,
        'America/Edmonton': -25200,
        'America/Godthab': -7200,
        'America/Guatemala': -21600,
        'America/Guyana': -14400,
        'America/Halifax': -14400,
        'America/Indiana/Indianapolis': -18000,
        'America/Inuvik': -25200,
        'America/Juneau': -32400,
        'America/La_Paz': -14400,
        'America/Lima': -18000,
        'America/Los_Angeles': -28800,
        'America/Mazatlan': -25200,
        'America/Mexico_City': -21600,
        'America/Monterrey': -21600,
        'America/Montevideo': -10800,
        'America/New_York': -18000,
        'America/Phoenix': -25200,
        'America/Puerto_Rico': -14400,
        'America/Regina': -21600,
        'America/Santiago': -14400,
        'America/Sao_Paulo': -10800,
        'America/St_Johns': -12600,
        'America/Tijuana': -28800,
        'America/Vancouver': -28800,
        'America/Winnipeg': -21600,
        'Asia/Almaty': 18000,
        'Asia/Baghdad': 10800,
        'Asia/Baku': 14400,
        'Asia/Bangkok': 25200,
        'Asia/Chongqing': 28800,
        'Asia/Colombo': 19800,
        'Asia/Dhaka': 21600,
        'Asia/Hong_Kong': 28800,
        'Asia/Irkutsk': 28800,
        'Asia/Jakarta': 25200,
        'Asia/Jerusalem': 7200,
        'Asia/Kabul': 16200,
        'Asia/Kamchatka': 43200,
        'Asia/Karachi': 18000,
        'Asia/Kathmandu': 20700,
        'Asia/Kolkata': 19800,
        'Asia/Krasnoyarsk': 25200,
        'Asia/Kuala_Lumpur': 28800,
        'Asia/Kuwait': 10800,
        'Asia/Magadan': 39600,
        'Asia/Muscat': 14400,
        'Asia/Novosibirsk': 25200,
        'Asia/Rangoon': 23400,
        'Asia/Riyadh': 10800,
        'Asia/Seoul': 32400,
        'Asia/Shanghai': 28800,
        'Asia/Singapore': 28800,
        'Asia/Srednekolymsk': 39600,
        'Asia/Taipei': 28800,
        'Asia/Tashkent': 18000,
        'Asia/Tbilisi': 14400,
        'Asia/Tehran': 12600,
        'Asia/Tokyo': 32400,
        'Asia/Ulaanbaatar': 28800,
        'Asia/Urumqi': 21600,
        'Asia/Vladivostok': 36000,
        'Asia/Yakutsk': 32400,
        'Asia/Yekaterinburg': 18000,
        'Asia/Yerevan': 14400,
        'Atlantic/Azores': -3600,
        'Atlantic/Cape_Verde': -3600,
        'Atlantic/South_Georgia': -7200,
        'Australia/Adelaide': 34200,
        'Australia/Brisbane': 36000,
        'Australia/Canberra': 36000,
        'Australia/Darwin': 34200,
        'Australia/Hobart': 36000,
        'Australia/Melbourne': 36000,
        'Australia/Perth': 28800,
        'Australia/Sydney': 36000,
        'Etc/GMT+12': -43200,
        'Etc/UTC': 0,
        'Europe/Amsterdam': 3600,
        'Europe/Athens': 7200,
        'Europe/Belgrade': 3600,
        'Europe/Berlin': 3600,
        'Europe/Bratislava': 3600,
        'Europe/Brussels': 3600,
        'Europe/Bucharest': 7200,
        'Europe/Budapest': 3600,
        'Europe/Copenhagen': 3600,
        'Europe/Dublin': 0,
        'Europe/Helsinki': 7200,
        'Europe/Istanbul': 10800,
        'Europe/Kaliningrad': 7200,
        'Europe/Kiev': 7200,
        'Europe/Lisbon': 0,
        'Europe/Ljubljana': 3600,
        'Europe/London': 0,
        'Europe/Madrid': 3600,
        'Europe/Minsk': 10800,
        'Europe/Moscow': 10800,
        'Europe/Paris': 3600,
        'Europe/Prague': 3600,
        'Europe/Riga': 7200,
        'Europe/Rome': 3600,
        'Europe/Samara': 14400,
        'Europe/Sarajevo': 3600,
        'Europe/Skopje': 3600,
        'Europe/Sofia': 7200,
        'Europe/Stockholm': 3600,
        'Europe/Tallinn': 7200,
        'Europe/Vienna': 3600,
        'Europe/Vilnius': 7200,
        'Europe/Volgograd': 10800,
        'Europe/Warsaw': 3600,
        'Europe/Zagreb': 3600,
        'Europe/Zurich': 3600,
        'Pacific/Apia': 46800,
        'Pacific/Auckland': 43200,
        'Pacific/Chatham': 45900,
        'Pacific/Fakaofo': 46800,
        'Pacific/Fiji': 43200,
        'Pacific/Guadalcanal': 39600,
        'Pacific/Guam': 36000,
        'Pacific/Honolulu': -36000,
        'Pacific/Majuro': 43200,
        'Pacific/Midway': -39600,
        'Pacific/Noumea': 39600,
        'Pacific/Pago_Pago': -39600,
        'Pacific/Port_Moresby': 36000,
        'Pacific/Tongatapu': 46800
    },
    // END GENERATED TIME ZONE TABLES

    type: 'PagerDutySync'
};
