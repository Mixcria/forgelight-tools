using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using Noth1z1.Audio;
using Noth1z1.Weapons;
using UnityEditor;
using UnityEngine;

namespace Noth1z1.EditorTools.Audio
{
    /// <summary>
    /// Asks for every sound id the game can ask for, and reports the ones that
    /// are not there.
    ///
    ///     Noth1z1 > Audio > Audit Sound Ids
    ///     -executeMethod Noth1z1.EditorTools.Audio.AudioAudit.RunBatch
    ///
    /// ---------------------------------------------------------------------
    /// WHY THIS IS WORTH A TOOL
    ///
    /// The runtime asks for sounds by STRING. `weapon.ak47.reload_mid` is
    /// composed at runtime from the equipped weapon's asset name, and
    /// `footstep.run.metal_grate` from a gait and a surface — so nothing about
    /// either is checked by the compiler, and a gap between what the code
    /// composes and what `audio-map.json` defines is invisible until somebody
    /// picks up that gun and reloads it on that surface.
    ///
    /// The failure mode is the quiet one this repo keeps meeting: `SoundBank`
    /// logs one warning per missing id per session and returns null, so the
    /// action simply makes no sound. Nothing fails. A player would report it as
    /// "the M24 reload is silent", months later.
    ///
    /// So the cross product is enumerated HERE, at edit time, against the same
    /// rules the runtime uses — the weapon keys come from `WeaponCatalogue`, not
    /// from a list typed out again — and the missing ones are named.
    ///
    /// A missing id is not necessarily a bug. H1Z1 did not record every action
    /// for every weapon: there is no bow dry-fire, and the .308's reload is
    /// authored as four bolt and magazine sounds rather than a three-phase one.
    /// So this reports and does not fail; the report is the thing to read.
    /// </summary>
    public static class AudioAudit
    {
        const string ReportPath = "reports/audio-audit.json";

        [MenuItem("Noth1z1/Audio/Audit Sound Ids", priority = 120)]
        public static void Run() => Audit(interactive: true);

        public static void RunBatch() => Audit(interactive: false);

        /// <summary>
        /// Ids the code composes for a weapon, given how that weapon reloads.
        ///
        /// **Weapon-aware on purpose.** Asking every gun for the full cross
        /// product reports 24 gaps that cannot happen: `WeaponAudio` only
        /// composes `reload_shell`/`pump` when `ReloadsOneAtATime` is set — the
        /// shotgun alone — and only composes `reload_start`/`mid`/`end` when it
        /// is not. An audit that cries wolf on two thirds of its findings is one
        /// nobody reads, so it mirrors the branch the code actually takes.
        ///
        /// `unequip` is listed as OPTIONAL rather than required: only the 1911
        /// has one of its own, and the code falls back to
        /// `weapon.generic.unequip` without warning.
        /// </summary>
        static string[] WeaponActions(WeaponDefinition weapon) => weapon.ReloadsOneAtATime
            ? new[] { "fire", "dryfire", "equip", "reload_shell", "pump" }
            : new[] { "fire", "dryfire", "equip", "reload_start", "reload_mid", "reload_end" };

        static readonly string[] OptionalWeaponActions = { "unequip" };

        /// <summary>
        /// Ids the code will ask for that H1Z1 never recorded, with the reason.
        ///
        /// These are ABSENCES IN THE SOURCE, not gaps in the map, and the
        /// difference matters: nothing can be done about them without inventing
        /// audio, which this pipeline does not do anywhere else. Listing them
        /// with a reason is what stops the next person re-deriving the same
        /// three findings and then either hunting for files that do not exist or
        /// quietly substituting a crossbow for a bow.
        ///
        /// Anything NOT on this list and still missing is a real gap.
        /// </summary>
        static readonly (string Id, string Reason)[] KnownAbsent =
        {
            ("weapon.bow.dryfire",
             "no bow dry-fire was recorded — an empty bow makes no sound to record"),
            ("weapon.bow.reload_mid",
             "the bow's draw is one 0.6 s sound (Play_Bow_Draw); there is no mid phase"),
            ("weapon.bow.reload_end",
             "the bow's draw is one 0.6 s sound (Play_Bow_Draw); there is no end phase"),
        };

        /// <summary>Fixed ids, by the component that asks for them.</summary>
        static readonly (string Owner, string[] Ids)[] FixedIds =
        {
            ("MenuAudio", new[]
            {
                "ui.select", "ui.hover", "ui.back", "ui.start_button", "ui.start_screen",
                "ui.menu_transition", "ui.transition_in", "ui.launch_game",
                "ui.menu_gear", "ui.menu_weapons", "ui.menu_rides", "ui.menu_emote",
                "music.main_menu", "music.loading", "music.launch_game",
            }),
            ("HudAudio", new[]
            {
                "ui.inventory_open", "ui.inventory_close",
                "ui.hit_flesh_head", "ui.hit_flesh_body", "ui.hit_armor_head", "ui.hit_armor_body",
                "ui.break_armor_head", "ui.break_armor_body",
                "ui.inventory_equip", "ui.inventory_drop", "ui.inventory_use",
                "ui.inventory_shred", "ui.inventory_right_click",
            }),
            ("PlayerBodyAudio", new[]
            {
                "player.breathing.slow", "player.breathing.med",
                "player.breathing.fast", "player.breathing.exhausted",
                "player.death", "ui.death",
                "player.damage_self", "player.damage_other", "player.hit_reaction",
            }),
            ("PlayerFootstepAudio", new[] { "player.jump_exert", "player.bodyfall" }),
            ("WeaponAudio", new[] { "weapon.generic.unequip" }),
        };

        static void Audit(bool interactive)
        {
            var bank = AssetDatabase.LoadAssetAtPath<SoundBank>("Assets/Resources/Audio/SoundBank.asset");
            if (bank == null)
            {
                Debug.LogError("[AudioAudit] no SoundBank — run Noth1z1 > Audio > Import Audio.");
                return;
            }

            var present = new HashSet<string>(StringComparer.Ordinal);
            foreach (SoundEvent sound in bank.Sounds)
                if (sound != null && !string.IsNullOrEmpty(sound.Id)) present.Add(sound.Id);

            var absentReasons = new Dictionary<string, string>(StringComparer.Ordinal);
            foreach ((string id, string reason) in KnownAbsent) absentReasons[id] = reason;

            var missing = new List<string>();
            var expected = new List<string>();
            var optional = new List<string>();
            var empty = new List<string>();
            int asked = 0;

            void Ask(string owner, string id)
            {
                asked++;
                if (present.Contains(id)) return;

                if (absentReasons.TryGetValue(id, out string reason)) expected.Add($"{id} — {reason}");
                else missing.Add($"{owner}: {id}");
            }

            // Asked for, but with a documented fallback when absent.
            void AskOptional(string owner, string id, string fallback)
            {
                asked++;
                if (!present.Contains(id)) optional.Add($"{owner}: {id} -> {fallback}");
            }

            foreach ((string owner, string[] ids) in FixedIds)
                foreach (string id in ids) Ask(owner, id);

            // Footsteps: the full cross product the code can compose.
            foreach (FootstepIds.Action action in Enum.GetValues(typeof(FootstepIds.Action)))
                foreach (SurfaceKind surface in Enum.GetValues(typeof(SurfaceKind)))
                    Ask("PlayerFootstepAudio", FootstepIds.Get(action, surface));

            // Weapons: keys from the catalogue's own asset names, exactly as
            // WeaponAudio derives them. Reading the assets rather than a typed
            // list is what stops this from going stale when a gun is added.
            var weapons = new List<WeaponDefinition>();
            foreach (string guid in AssetDatabase.FindAssets("t:WeaponDefinition"))
            {
                var weapon = AssetDatabase.LoadAssetAtPath<WeaponDefinition>(AssetDatabase.GUIDToAssetPath(guid));
                if (weapon != null) weapons.Add(weapon);
            }

            weapons.Sort((a, b) => string.CompareOrdinal(a.name, b.name));
            var weaponNames = new List<string>(weapons.Count);

            foreach (WeaponDefinition weapon in weapons)
            {
                string key = weapon.name.ToLowerInvariant();
                weaponNames.Add(key);

                foreach (string action in WeaponActions(weapon))
                    Ask("WeaponAudio", $"weapon.{key}.{action}");

                foreach (string action in OptionalWeaponActions)
                    AskOptional("WeaponAudio", $"weapon.{key}.{action}", "weapon.generic.unequip");
            }

            // Anything in the bank that would play silence.
            foreach (SoundEvent sound in bank.Sounds)
                if (sound != null && !sound.HasAudio) empty.Add(sound.Id);

            /* A known-absent id that has since been mapped means the reason is
             * stale. Reported, because a list of excuses nobody prunes is how
             * an audit stops meaning anything. */
            var staleReasons = new List<string>();
            foreach ((string id, string _) in KnownAbsent)
                if (present.Contains(id)) staleReasons.Add(id);

            string summary =
                $"{present.Count} sound(s) in the bank\n" +
                $"{asked} id(s) the code can ask for\n" +
                $"{missing.Count} missing\n" +
                $"{expected.Count} absent in the source, with a reason\n" +
                $"{optional.Count} absent but covered by a fallback\n" +
                $"{empty.Count} present but with no clips";

            Debug.Log($"[AudioAudit] {summary.Replace("\n", "  |  ")}");

            foreach (string m in missing) Debug.LogWarning($"[AudioAudit] missing {m}");
            foreach (string e in empty) Debug.LogError($"[AudioAudit] '{e}' has no clips and will play nothing");
            foreach (string s in staleReasons)
                Debug.LogWarning($"[AudioAudit] '{s}' is listed as absent in the source but IS in the bank — drop the KnownAbsent entry.");

            WriteReport(present.Count, asked, missing, expected, optional, empty, weaponNames);

            if (interactive)
                EditorUtility.DisplayDialog("Audit Sound Ids", $"{summary}\n\nSee {ReportPath}", "OK");
        }

        static void WriteReport(int bankCount, int asked, List<string> missing, List<string> expected,
                                List<string> optional, List<string> empty, List<string> weapons)
        {
            var json = new StringBuilder();
            json.AppendLine("{");
            json.AppendLine($"  \"generated\": \"{DateTime.UtcNow:o}\",");
            json.AppendLine($"  \"bankSounds\": {bankCount},");
            json.AppendLine($"  \"idsAsked\": {asked},");
            json.AppendLine($"  \"missingCount\": {missing.Count},");
            json.AppendLine($"  \"absentInSourceCount\": {expected.Count},");
            json.AppendLine($"  \"fallbackCount\": {optional.Count},");
            json.AppendLine($"  \"emptyCount\": {empty.Count},");
            json.AppendLine($"  \"weapons\": [{string.Join(", ", weapons.ConvertAll(w => $"\"{w}\""))}],");
            AppendArray(json, "missing", missing, comma: true);
            AppendArray(json, "absentInSource", expected, comma: true);
            AppendArray(json, "fallback", optional, comma: true);
            AppendArray(json, "empty", empty, comma: false);
            json.AppendLine("}");

            string root = Path.GetDirectoryName(Application.dataPath);
            string path = Path.Combine(root, ReportPath.Replace('/', Path.DirectorySeparatorChar));
            Directory.CreateDirectory(Path.GetDirectoryName(path));
            File.WriteAllText(path, json.ToString(), Encoding.UTF8);
        }

        static void AppendArray(StringBuilder json, string name, List<string> values, bool comma)
        {
            json.AppendLine($"  \"{name}\": [");
            for (int i = 0; i < values.Count; i++)
            {
                string escaped = values[i].Replace("\\", "\\\\").Replace("\"", "\\\"");
                json.AppendLine($"    \"{escaped}\"{(i + 1 < values.Count ? "," : string.Empty)}");
            }

            json.AppendLine($"  ]{(comma ? "," : string.Empty)}");
        }
    }
}
