// Generates the ServiceNow -> PagerDuty time zone tables in PagerDutySync.js, and tz/mapping.tsv (the full comparison).
//
//   java tz/BuildTzMapping.java            (run from the repo root; any JDK 17+, newer = newer tzdata)
//
// Inputs:
//   - ServiceNow's time zones: every java.util.TimeZone ID. ServiceNow's time zone choice lists (sys_user.time_zone, which
//     cmn_schedule.time_zone shares) are Java TimeZone IDs; an instance may hide some, but it can't offer one Java doesn't know.
//   - PagerDuty's time zones: tz/pagerduty_zones.txt, copied from the "Time Zone" table at
//     https://docs.pagerduty.com/developer/types (141 identifiers as of 2026-11). PagerDuty rejects anything else, even valid
//     IANA names (confirmed live: Asia/Manila).
//
// For each ServiceNow ID, in this order:
//   native      it is on PagerDuty's list; sent as-is (not in any table)
//   alias       Java itself resolves it to a PagerDuty zone (the three-letter IDs, e.g. IST -> Asia/Kolkata)
//   link        a PagerDuty zone with identical rules since 1970 (an IANA link, e.g. US/Eastern -> America/New_York)
//   same_rules  a PagerDuty zone with identical offsets and DST transitions 2025-2039 (e.g. Asia/Manila -> Asia/Singapore)
//   approx_*    no PagerDuty zone behaves the same; the nearest one is used and the sync logs a warning when a rota uses it
// alias/link/same_rules go in TZ_CANONICAL_ALIASES, approx_* in TZ_APPROXIMATE_ALIASES. Where several PagerDuty zones are
// equivalent, the pick is cosmetic (PagerDuty behaves the same); the best-known name wins.
import java.nio.file.*; import java.time.*; import java.util.*; import java.util.stream.*;

public class BuildTzMapping {
  static final Instant FROM = Instant.parse("2025-01-01T00:00:00Z"), TO = Instant.parse("2040-01-01T00:00:00Z"), HIST = Instant.parse("1970-01-01T00:00:00Z");
  static final Instant JAN = Instant.parse("2026-01-15T00:00:00Z"), JUL = Instant.parse("2026-07-15T00:00:00Z");
  static final List<String> PREF = List.of("America/New_York", "America/Chicago", "America/Denver", "America/Los_Angeles", "America/Phoenix",
      "America/Halifax", "America/Mexico_City", "America/Bogota", "America/Sao_Paulo", "America/Argentina/Buenos_Aires", "Etc/UTC", "Europe/London",
      "Europe/Berlin", "Europe/Paris", "Europe/Athens", "Africa/Johannesburg", "Africa/Nairobi", "Asia/Kolkata", "Asia/Singapore", "Asia/Shanghai",
      "Asia/Tokyo", "Asia/Muscat", "Australia/Sydney", "Pacific/Auckland", "Pacific/Honolulu");
  static final String BEGIN = "    // BEGIN GENERATED TIME ZONE TABLES", END = "    // END GENERATED TIME ZONE TABLES";

  static String sig(ZoneId z, Instant from) {
    var r = z.getRules(); var sb = new StringBuilder(r.getOffset(from).toString());
    for (var t = r.nextTransition(from); t != null && t.getInstant().isBefore(TO); t = r.nextTransition(t.getInstant()))
      sb.append('|').append(t.getInstant().getEpochSecond()).append(t.getOffsetAfter());
    return sb.toString();
  }
  static int off(ZoneId z, Instant i) { return z.getRules().getOffset(i).getTotalSeconds(); }
  static String seasons(ZoneId z) { return z.getRules().getOffset(JAN) + "/" + z.getRules().getOffset(JUL); }
  static boolean dst(ZoneId z) { return off(z, JAN) != off(z, JUL); }
  static String region(String id) { int i = id.indexOf('/'); return i < 0 ? "" : id.substring(0, i); }
  static String city(String id) { return id.substring(id.lastIndexOf('/') + 1); }
  static int pref(String p) { int i = PREF.indexOf(p); return i < 0 ? PREF.size() : i; }
  static String q(String s) { return "'" + s + "'"; }

  public static void main(String[] args) throws Exception {
    Path root = Path.of(args.length > 0 ? args[0] : ".");
    List<String> pd = Files.readAllLines(root.resolve("tz/pagerduty_zones.txt")).stream().map(String::trim)
        .filter(s -> !s.isEmpty() && !s.startsWith("#")).distinct().collect(Collectors.toList());
    Map<String, ZoneId> pz = new LinkedHashMap<>(); for (String p : pd) pz.put(p, ZoneId.of(p));
    String[] ids = TimeZone.getAvailableIDs(); Arrays.sort(ids);
    String tzdata = java.time.zone.ZoneRulesProvider.getVersions("UTC").lastKey();

    var tsv = new StringBuilder("servicenow_id\tmatch\tpagerduty_zone\tservicenow_jan/jul\tpagerduty_jan/jul\tnote\n");
    var exact = new StringBuilder(); var approx = new StringBuilder(); var offsets = new StringBuilder();
    Map<String, Integer> counts = new TreeMap<>();
    for (String id : ids) {
      ZoneId z = TimeZone.getTimeZone(id).toZoneId(); String res = z.getId(), reg = region(res), cty = city(id);
      String kind, pick, note = "";
      if (pd.contains(id)) { kind = "native"; pick = id; }
      else if (pd.contains(res)) { kind = "alias"; pick = res; note = "Java treats " + id + " as " + res; }
      else {
        String s = sig(z, FROM), h = sig(z, HIST);
        List<String> same = pd.stream().filter(p -> sig(pz.get(p), FROM).equals(s)).collect(Collectors.toList());
        if (!same.isEmpty()) {
          Set<String> links = same.stream().filter(p -> sig(pz.get(p), HIST).equals(h)).collect(Collectors.toSet());
          pick = same.stream().min(Comparator.<String, Boolean>comparing(p -> !city(p).equals(cty)).thenComparing(p -> !links.contains(p))
              .thenComparing(p -> !region(p).equals(reg)).thenComparing(BuildTzMapping::pref)).get();
          kind = links.contains(pick) ? "link" : "same_rules";
          note = "equivalent: " + String.join(", ", same);
        } else {
          int j = off(z, JAN), u = off(z, JUL); boolean d = dst(z);
          pick = pd.stream().min(Comparator.<String, Integer>comparing(p -> Math.abs(off(pz.get(p), JAN) - j) + Math.abs(off(pz.get(p), JUL) - u))
              .thenComparing(p -> dst(pz.get(p)) != d).thenComparing(p -> !region(p).equals(reg)).thenComparing(BuildTzMapping::pref)).get();
          boolean sameOffsets = seasons(pz.get(pick)).equals(seasons(z));
          kind = sameOffsets ? "approx_dst_dates" : "approx_offset";
          note = sameOffsets ? "same offsets, different DST switch dates" : "no PagerDuty zone has these offsets; nearest";
        }
      }
      if (kind.startsWith("approx")) approx.append("        ").append(q(id)).append(": ").append(q(pick)).append(", // ").append(seasons(z))
          .append(" -> ").append(seasons(pz.get(pick))).append(sameOffsetsNote(kind)).append('\n');
      else if (!kind.equals("native")) exact.append("        ").append(q(id)).append(": ").append(q(pick)).append(",\n");
      counts.merge(kind, 1, Integer::sum);
      tsv.append(id).append('\t').append(kind).append('\t').append(pick).append('\t').append(seasons(z)).append('\t')
          .append(seasons(pz.get(pick))).append('\t').append(note).append('\n');
    }
    for (String p : pd) offsets.append("        ").append(q(p)).append(": ").append(pz.get(p).getRules().getStandardOffset(JAN).getTotalSeconds()).append(",\n");

    String block = BEGIN + "\n"
        + "    // Do not edit by hand: regenerate with `java tz/BuildTzMapping.java` (see that file and tz/mapping.tsv).\n"
        + "    // Generated from " + ids.length + " Java/ServiceNow time zone IDs and " + pd.size() + " PagerDuty zones, tzdata " + tzdata + ": " + counts + ".\n"
        + "    // ServiceNow ID -> PagerDuty zone with identical offsets and DST rules (2025-2039).\n"
        + "    TZ_CANONICAL_ALIASES: {\n" + trimComma(exact) + "    },\n\n"
        + "    // ServiceNow ID -> nearest PagerDuty zone, where PagerDuty has no exact equivalent (logged as a warning when used).\n"
        + "    TZ_APPROXIMATE_ALIASES: {\n" + trimComma(approx) + "    },\n\n"
        + "    // Every zone PagerDuty accepts, with its standard-time (non-DST) UTC offset in seconds -- the fallback for\n"
        + "    // _localizedIso, and the list _canonicalizeTimeZone checks against.\n"
        + "    STANDARD_UTC_OFFSET_SECONDS: {\n" + trimComma(offsets) + "    },\n"
        + END;
    Path js = root.resolve("PagerDutySync.js"); String src = Files.readString(js);
    int a = src.indexOf(BEGIN), b = src.indexOf(END);
    if (a < 0 || b < a) throw new IllegalStateException("PagerDutySync.js: GENERATED TIME ZONE TABLES markers not found");
    Files.writeString(js, src.substring(0, a) + block + src.substring(b + END.length()));
    Files.writeString(root.resolve("tz/mapping.tsv"), tsv.toString());
    System.out.println("tzdata " + tzdata + ", " + ids.length + " ServiceNow IDs, " + pd.size() + " PagerDuty zones: " + counts);
  }
  static String sameOffsetsNote(String kind) { return kind.equals("approx_dst_dates") ? " (different DST dates)" : ""; }
  // The last entry of a table must not end with a comma (old ServiceNow Rhino engines reject trailing commas).
  static String trimComma(StringBuilder sb) {
    String s = sb.toString(); int i = s.lastIndexOf(",");
    if (i < 0) return s;
    int nl = s.indexOf('\n', i); String tail = s.substring(i + 1, nl < 0 ? s.length() : nl);
    return (tail.isBlank() || tail.trim().startsWith("//")) && s.substring(i + 1).indexOf("\n        '") < 0 ? s.substring(0, i) + s.substring(i + 1) : s;
  }
}
